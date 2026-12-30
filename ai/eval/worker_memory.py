"""Measures what each of the AI Worker's models adds to its memory.

Development only: the "memoryBytes" of each manifest in deploy/models, which
the photo service's gate weighs before background work loads the model
(docs/architecture/photo-objects.md#资源策略). Starts the Worker with the given
arguments and sends one request per model in the order a scan loads them,
printing after each the Worker's resident memory and its cgroup's memory and
peak, page cache included, as the gate counts it. With --text-photo it then
releases those models and reads that photo's text, as the reading phase does
(docs/architecture/photo-ocr.md#资源策略): the cgroup then holds the
llama-server child too, which the Worker's own resident memory leaves out.

Run it as the only process in a fresh cgroup (a container, or a scope of its
own: the cgroup is the one this process is in), with the model files already
in the page cache as they stay on the device, and the XNNPack cache kept
between runs as CacheDirectory keeps it: one container per run, the second and
later runs being the ones that count.

    docker run --rm --network none -v anas-xnnpack:/cache -v "$PWD/ai:/src/ai:ro" \\
        -v "$PWD/deploy/models:/manifests:ro" -v /mnt/d/A-NAS-models:/models:ro -v PHOTOS:/photos:ro \\
        anas-ai-dev-ort:trixie /opt/anas-ai/bin/python -I /src/ai/eval/worker_memory.py \\
        --photo /photos/pet.jpg --faces-photo /photos/group.jpg -- \\
        --model /models/embeddinggemma-2-740m/embeddinggemma-2-740m.litertlm \\
        --manifest /manifests/embeddinggemma-2-740m.json --cache-dir /cache ...

PET is a photo with one animal and no face, GROUP one with several faces.
An incomplete run stops the measured Worker just as a successful run does.
"""

import argparse
import json
import os
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor

# Also support the documented standalone invocation with python -I.
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from anas_ai.protocol import MAX_FRAME

AI = sys.path[0]


def call(path, request, image=None):
    """Sends one request the way internal/aiworker does and returns the response."""
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
        conn.connect(path)
        payload = json.dumps(request).encode()
        frame = struct.pack(">I", len(payload)) + payload
        if image is None:
            conn.sendall(frame)
        else:
            with open(image, "rb") as file:
                socket.send_fds(conn, [frame], [file.fileno()])
        with conn.makefile("rb") as stream:
            return read_response(stream)


def read_response(stream):
    header = stream.read(4)
    if len(header) != 4:
        raise EOFError("Worker disconnected before its response header was complete")
    (length,) = struct.unpack(">I", header)
    if length > MAX_FRAME:
        raise ValueError("Worker response exceeds the frame limit")
    body = stream.read(length)
    if len(body) != length:
        raise EOFError("Worker disconnected before its response body was complete")
    return json.loads(body)


def resident(pid):
    """The process's resident memory and its peak, in bytes."""
    values = {}
    with open(f"/proc/{pid}/status", encoding="ascii") as file:
        for line in file:
            name, _, rest = line.partition(":")
            if name in ("VmRSS", "VmHWM"):
                values[name] = int(rest.split()[0]) << 10
    return values["VmRSS"], values["VmHWM"]


def own_cgroup():
    """This process's cgroup v2 directory."""
    with open("/proc/self/cgroup", encoding="ascii") as file:
        for line in file:
            if line.startswith("0::"):
                return "/sys/fs/cgroup" + line[3:].strip().rstrip("/")
    return "/sys/fs/cgroup"


def cgroup(directory, name):
    with open(f"{directory}/memory.{name}", encoding="ascii") as file:
        return int(file.read())


def anonymous(directory):
    """The cgroup's anonymous memory: what the kernel cannot reclaim without swap."""
    with open(f"{directory}/memory.stat", encoding="ascii") as file:
        for line in file:
            key, _, value = line.partition(" ")
            if key == "anon":
                return int(value)
    raise ValueError("memory.stat has no anon entry")


def measure(args, path, worker):
    directory = own_cgroup()
    deadline = time.monotonic() + 300
    while not os.path.exists(path):
        if time.monotonic() > deadline or worker.poll() is not None:
            raise SystemExit("the Worker did not start")
        time.sleep(0.2)
    print(f"{'MiB':20s}{'rss':>8s}{'+peak':>8s}{'cgroup':>8s}{'+peak':>8s}")
    last_rss, last_cgroup = 0, 0

    def step(name, request, image=None):
        nonlocal last_rss, last_cgroup
        if request is not None:
            response = call(path, request, image)
            if not response.get("ok"):
                raise SystemExit(f"{name}: {response}")
        rss, rss_peak = resident(worker.pid)
        current, peak = cgroup(directory, "current"), cgroup(directory, "peak")
        print(f"{name:20s}{rss >> 20:8d}{(rss_peak - last_rss) >> 20:8d}{current >> 20:8d}{(peak - last_cgroup) >> 20:8d}")
        last_rss, last_cgroup = rss, current
        return request is not None and response

    step("started", None)
    info = step("info", {"op": "info"})
    print(f"  info says memoryBytes = {info.get('memoryBytes', 0) >> 20} MiB, "
          f"ocrMemoryBytes = {info.get('ocrMemoryBytes', 0) >> 20} MiB")
    if args.text_photo:
        started, started_anonymous = cgroup(directory, "current"), anonymous(directory)
    step("embed_image", {"op": "embed_image"}, args.photo)
    detected = step("detect_objects", {"op": "detect_objects"}, args.photo)
    step("detect_faces (none)", {"op": "detect_faces"}, args.photo)
    step("detect_faces", {"op": "detect_faces"}, args.faces_photo)
    boxes = [box[2:] for box in detected["boxes"][:1]] or [[0.1, 0.1, 0.9, 0.9]]
    step("embed_animals", {"op": "embed_animals", "boxes": boxes}, args.photo)
    if args.text_photo:
        step("release detector", {"op": "release", "what": "detector"})
        measure_reading(directory, started, started_anonymous, step, args.text_photo)


def sample_anonymous(directory, baseline, done):
    highest = None
    while not done.wait(0.2):
        highest = max(baseline if highest is None else highest, anonymous(directory))
    return highest


def measure_reading(directory, started, started_anonymous, step, photo):
    before, before_anonymous = cgroup(directory, "current"), anonymous(directory)
    # The cgroup peak includes reclaimable file pages. Sample anonymous
    # memory separately while reading, never reporting an empty sample as zero.
    done = threading.Event()

    # Reset and read the same descriptor. On older kernels a rejected
    # buffered write would be retried at seek and close, hiding the fallback.
    with open(f"{directory}/memory.peak", "r+b", buffering=0) as peak_file, ThreadPoolExecutor(max_workers=1) as sampler:
        try:
            samples = sampler.submit(sample_anonymous, directory, before_anonymous, done)
            try:
                peak_file.write(b"reset")
                since = "the release"
            except OSError:
                since = "the start (this kernel cannot reset the peak)"
            began = time.monotonic()
            reading = step("read_text", {"op": "read_text", "kind": "text"}, photo)
        finally:
            done.set()
        highest = samples.result()
        peak_file.seek(0)
        peak = int(peak_file.read())
    print(f"  read in {time.monotonic() - began:.1f} s, {len(reading['reading']['text'])} characters, "
          f"finish {reading['reading']['finish']}")
    print(f"  cgroup peak since {since}: {(peak - before) >> 20} MiB over the released Worker, "
          f"{(peak - started) >> 20} MiB over its start")
    if highest is None:
        print("  anonymous memory unavailable: no samples during reading")
    else:
        print(f"  anonymous peak: {(highest - before_anonymous) >> 20} MiB over the released Worker, "
              f"{(highest - started_anonymous) >> 20} MiB over its start")


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--photo", required=True, help="a photo with one animal and no face")
    parser.add_argument("--faces-photo", required=True, help="a photo with several faces")
    parser.add_argument("--text-photo", help="a photo with text, read after the other models are released")
    parser.add_argument("worker", nargs=argparse.REMAINDER, help="-- and the Worker's arguments")
    args = parser.parse_args()
    worker_args = args.worker[1:] if args.worker[:1] == ["--"] else args.worker
    with tempfile.TemporaryDirectory() as directory:
        path = os.path.join(directory, "ai.sock")
        with subprocess.Popen([sys.executable, "-m", "anas_ai.worker", "--socket", path, *worker_args],
                              cwd=AI, env={**os.environ, "PYTHONPATH": AI}) as worker:
            try:
                measure(args, path, worker)
            finally:
                # Graceful termination lets the Worker stop its OCR child too.
                if worker.poll() is None:
                    worker.terminate()
                # Popen's context manager waits before the directory is removed.


if __name__ == "__main__":
    main()
