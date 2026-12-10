"""AI providers: image vectors through MediaPipe, object detection through
ONNX Runtime, faces through OpenCV (and ONNX Runtime for an ArcFace-style
recognition model), animal identity vectors through ONNX Runtime, the text in
photos through a llama-server child process, aesthetic scores through
PyTorch, and deterministic fakes of each.

Only the real providers import their runtimes (and NumPy and Pillow), so the
Worker and its tests run with the Python standard library alone when the
fakes are used.
"""

import base64
import contextlib
import gc
import hashlib
import http.client
import importlib.metadata
import io
import json
import logging
import math
import multiprocessing
import os
import pathlib
import re
import shutil
import socket
import ssl
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse

from anas_ai import describe as montage_card

# The Worker's logger (anas_ai.worker).
log = logging.getLogger("anas-ai")


class InvalidInput(Exception):
    """The provider cannot process this input; the same input fails again."""


class Unavailable(Exception):
    """The provider cannot serve at all, for example without its model."""


class Cancelled(Exception):
    """The caller hung up, so the work was stopped before it finished."""


class Failed(Exception):
    """The provider failed on an input it accepted, for a reason that may pass; the work is tried again later."""


class InvalidResult(Exception):
    """The model's answer did not fit what was asked for, however often it was asked again."""


# AI works in idle time with what the device has, but leaves these cores to
# the photo service and the user, so that a request arriving mid-inference is
# served at once (docs/architecture/photo-objects.md#资源策略).
RESERVED_CORES = 2


def inference_threads():
    """The cores this process may run on, less the reserve, and at least one."""
    return max(1, len(os.sched_getaffinity(0)) - RESERVED_CORES)


def read_manifest(manifest_path):
    """Returns a model's manifest, which must give its memoryBytes.

    memoryBytes is how much the Worker's memory, as its cgroup counts it,
    grows the first time the model runs, with the model file already in the
    page cache. The photo service's gate weighs it before background work
    loads the model (docs/architecture/photo-objects.md#资源策略).
    """
    try:
        with open(manifest_path, encoding="utf-8") as file:
            manifest = json.load(file)
    except (OSError, ValueError) as error:
        raise Unavailable(f"the manifest {manifest_path}: {error}") from error
    if not isinstance(manifest, dict):
        raise Unavailable(f"the manifest {manifest_path} must be an object")
    memory = manifest.get("memoryBytes")
    if type(memory) is not int or memory < 0:
        raise Unavailable(f"the manifest {manifest_path} gives no memoryBytes")
    return manifest


def verify_model(model_path, manifest_path):
    """Returns the manifest when model_path is exactly the file it pins."""
    manifest = read_manifest(manifest_path)
    verify_file(model_path, manifest)
    return manifest


def verify_file(model_path, manifest, stopped=None):
    """Raises Unavailable unless model_path has the manifest's size and SHA-256.

    stopped, when given, is asked between chunks and raises Cancelled once it
    says so: hashing gigabytes takes seconds.
    """
    try:
        size = os.stat(model_path).st_size
    except OSError as error:
        raise Unavailable(f"model file {model_path}: {error.strerror}") from error
    if size != manifest["sizeBytes"]:
        raise Unavailable(f"model file {model_path} has {size} bytes, the manifest pins {manifest['sizeBytes']}")
    digest = hashlib.sha256()
    with open(model_path, "rb") as file:
        for chunk in iter(lambda: file.read(1 << 20), b""):
            if stopped is not None and stopped():
                raise Cancelled()
            digest.update(chunk)
    if digest.hexdigest() != manifest["sha256"]:
        raise Unavailable(f"model file {model_path} does not match the manifest's SHA-256")


def model_parts(model_path, manifest):
    """The files a model is read from, each with what pins it.

    That is model_path itself, unless the manifest lists parts: a model that
    llama.cpp's gguf-split cut in two so that each package of it stays under
    GitHub's 2 GiB limit for a file (docs/decisions/2026-11-11-update-hosting.md).
    The parts are then in the directory model_path's links lead to, first
    part first: llama.cpp opens the first and finds the others by its name.
    """
    parts = manifest.get("parts")
    if not parts:
        return ((model_path, manifest),)
    directory = os.path.dirname(os.path.realpath(model_path))
    files = []
    for part in parts:
        name = part.get("file")
        if not isinstance(name, str) or not name or os.path.basename(name) != name:
            raise Unavailable(f"the manifest of {model_path} lists a part without a plain file name")
        files.append((os.path.join(directory, name), part))
    return tuple(files)


# The LiteRT package carries image signatures of 70 and 140 soft tokens.
# 70 is about three times faster on a 4-core CPU with similar zero-shot
# results in the first trial; the benchmark decides between them.
VISION_TOKENS = (70, 140)


class MediaPipeProvider:
    """EmbeddingGemma 2 through MediaPipe's Universal Embedder."""

    # EmbeddingGemma's retrieval prompt; images get none. The label
    # calibration (docs/research/photo-ai-label-calibration.md) found it the
    # better of the prompts tried for Chinese search.
    QUERY_PROMPT = "task: search result | query: {}"

    def __init__(self, model_path, manifest_path, vision_tokens=70, cache_dir=None):
        if vision_tokens not in VISION_TOKENS:
            raise ValueError(f"vision tokens must be one of {VISION_TOKENS}")
        manifest = verify_model(model_path, manifest_path)
        try:
            import mediapipe
            from mediapipe.tasks.python.core.base_options import BaseOptions
            from mediapipe.tasks.python.retrieval.universal_embedder import (
                UniversalEmbedder,
                UniversalEmbedderOptions,
            )
        except ImportError as error:
            # A runtime that cannot load MediaPipe is a broken installation,
            # not a reason to crash: under socket activation every connection
            # would restart the Worker until systemd gives up on the socket.
            raise Unavailable(f"the AI runtime cannot load MediaPipe: {error}") from error

        self._embedder = UniversalEmbedder.create_from_options(
            UniversalEmbedderOptions(
                base_options=BaseOptions(model_asset_path=model_path),
                l2_normalize=True,
                vision_tokens_per_image=vision_tokens,
                # XNNPack keeps repacked weights here; by default it tries the
                # model's own directory, which is read-only in deployment.
                cache_dir=cache_dir,
            )
        )
        self.dimensions = len(self._vector(self._embedder.embed_text("probe")))
        # The text probe has run; what the first image adds is still to come.
        self.memory = manifest["memoryBytes"]
        # The runtime and the token budget change the vectors, so they are
        # part of the model the vectors came from.
        self.model = (
            f"{manifest['name']}@{manifest['sha256'][:12]}"
            f"+mediapipe-{mediapipe.__version__}+tok{vision_tokens}+l2"
        )

    def embed_image(self, data):
        try:
            result = self._embedder.embed_image(data)
        except (RuntimeError, ValueError) as error:
            raise InvalidInput(str(error)) from error
        return self._vector(result)

    def embed_text(self, text):
        return self._vector(self._embedder.embed_text(text))

    def embed_query(self, text):
        return self.embed_text(self.QUERY_PROMPT.format(text))

    def close(self):
        self._embedder.close()

    @staticmethod
    def _vector(result):
        return [float(value) for value in result.embeddings[0].embedding]


class FakeProvider:
    """A deterministic stand-in: equal images get equal unit vectors."""

    memory = 0

    def __init__(self, dimensions=768):
        self.dimensions = dimensions
        self.model = f"fake-sha256-{dimensions}"

    def embed_image(self, data):
        if not data:
            raise InvalidInput("empty image")
        return self._vector(data)

    def embed_query(self, text):
        return self._vector(text.encode())

    def _vector(self, data):
        values = []
        counter = 0
        while len(values) < self.dimensions:
            block = hashlib.sha256(counter.to_bytes(4, "big") + data).digest()
            values.extend(byte / 255 - 0.5 for byte in block)
            counter += 1
        values = values[: self.dimensions]
        norm = math.sqrt(sum(value * value for value in values)) or 1.0
        return [value / norm for value in values]

    def close(self):
        pass


def encode_vector(vector):
    """Little-endian float32, as the protocol carries vectors."""
    return struct.pack(f"<{len(vector)}f", *vector)


# The detector's square input. Like the evaluation
# (docs/research/photo-ai-object-detection.md), the photo is resized to it
# without keeping its aspect ratio, and the boxes above MIN_BOX_SCORE are kept,
# at most MAX_BOXES, so that search can weigh every score.
DETECTOR_INPUT = 640
MIN_BOX_SCORE = 0.05
MAX_BOXES = 100


class RunHandle:
    """Lets the Worker stop a detection from another thread."""

    terminate = False


class OnnxDetector:
    """D-FINE (Objects365) exported with its post-processing, through ONNX Runtime.

    The export takes "images" (N x 3 x 640 x 640, RGB in [0, 1]) and
    "orig_target_sizes" (N x 2) and returns "labels", "boxes" (corners scaled
    to the sizes) and "scores" for its 300 queries. The session is created on
    the first detection and dropped by release(), so the model's memory is held
    only while there is work.
    """

    def __init__(self, model_path, manifest_path, threads=None):
        manifest = verify_model(model_path, manifest_path)
        try:
            version = importlib.metadata.version("onnxruntime")
        except importlib.metadata.PackageNotFoundError as error:
            raise Unavailable("the AI runtime has no ONNX Runtime") from error
        self._path = model_path
        self._session = None
        self.memory = manifest["memoryBytes"]
        self.threads = threads or inference_threads()
        # The runtime, the input size and what is kept change the boxes, so
        # they are part of the model the boxes came from.
        self.model = (
            f"{manifest['name']}@{manifest['sha256'][:12]}"
            f"+ort-{version}+{DETECTOR_INPUT}+s{MIN_BOX_SCORE:g}k{MAX_BOXES}"
        )

    def run_options(self):
        import onnxruntime

        return onnxruntime.RunOptions()

    def detect(self, data, run):
        import numpy

        pixels = detector_pixels(data)
        size = numpy.array([[DETECTOR_INPUT, DETECTOR_INPUT]], dtype=numpy.int64)
        try:
            labels, boxes, scores = self._load().run(["labels", "boxes", "scores"],
                                                     {"images": pixels, "orig_target_sizes": size}, run)
        except Exception:  # pylint: disable=broad-except
            # A terminated run fails with ONNX Runtime's generic error.
            if not run.terminate:
                raise
            labels = None
        # Raised outside the handler, so no traceback keeps this frame, or the
        # session it ran, alive after a release.
        if labels is None:
            raise Cancelled()
        return kept_boxes(labels[0].tolist(), (boxes[0] / DETECTOR_INPUT).tolist(), scores[0].tolist())

    def release(self):
        """Drops the session and its threads. A session still referenced from
        a reference cycle, such as a stored exception, would otherwise linger
        until the cyclic collector happens to run, and each reload would add
        another (seen on the local stack: about 11 threads and 150 MB a time)."""
        self._session = None
        gc.collect()

    def _load(self):
        if self._session is None:
            try:
                import onnxruntime
            except ImportError as error:
                raise Unavailable(f"the AI runtime cannot load ONNX Runtime: {error}") from error
            options = onnxruntime.SessionOptions()
            options.intra_op_num_threads = self.threads
            options.inter_op_num_threads = 1
            # Idle threads sleep instead of spinning. Spinning held every
            # thread's core between operators: beside a kiosk-like load on
            # eight cores it tripled the CPU each photo took and the load's
            # waiting for a core, and slowed detection itself
            # (docs/investigations/2026-10-13-idle-detection-used-one-core.md).
            options.add_session_config_entry("session.intra_op.allow_spinning", "0")
            self._session = onnxruntime.InferenceSession(self._path, options, providers=["CPUExecutionProvider"])
        return self._session


def detector_pixels(data):
    """The detector's input from the photo service's JPEG."""
    import numpy
    from PIL import Image, ImageOps, UnidentifiedImageError

    try:
        with Image.open(io.BytesIO(data)) as opened:
            image = ImageOps.exif_transpose(opened).convert("RGB")
            resized = image.resize((DETECTOR_INPUT, DETECTOR_INPUT), Image.Resampling.BILINEAR)
    except (UnidentifiedImageError, OSError, ValueError) as error:
        raise InvalidInput(f"not an image: {error}") from error
    return (numpy.asarray(resized, dtype=numpy.float32) / 255.0).transpose(2, 0, 1)[None]


def kept_boxes(labels, boxes, scores):
    """[class, score, x0, y0, x1, y1] above MIN_BOX_SCORE, best first, corners in [0, 1]."""
    found = []
    for label, box, score in zip(labels, boxes, scores, strict=True):
        if score >= MIN_BOX_SCORE:
            corners = [round(min(1.0, max(0.0, value)), 4) for value in box]
            found.append([int(label), round(float(score), 4), *corners])
    found.sort(key=lambda box: -box[1])
    return found[:MAX_BOXES]


class FakeDetector:
    """A deterministic stand-in: equal images get equal boxes.

    delay keeps a detection running for that long, checking whether it was
    told to stop, so that tests can cancel one.
    """

    model = "fake-detector-sha256"
    memory = 0

    def __init__(self, delay=0.0):
        self.delay = delay
        self.loaded = False
        self.cancelled = 0

    def run_options(self):
        return RunHandle()

    def detect(self, data, run):
        if not data:
            raise InvalidInput("empty image")
        self.loaded = True
        deadline = time.monotonic() + self.delay
        while time.monotonic() < deadline:
            if run.terminate:
                self.cancelled += 1
                raise Cancelled()
            time.sleep(0.01)
        digest = hashlib.sha256(data).digest()
        labels, boxes, scores = [], [], []
        for i in range(digest[0] % 4):
            part = digest[1 + 6 * i: 7 + 6 * i]
            x0, y0 = part[2] / 510, part[3] / 510
            labels.append(1 + part[0] % 365)
            scores.append(0.3 + part[1] / 255 * 0.7)
            boxes.append([x0, y0, x0 + 0.5, y0 + 0.5])
        return kept_boxes(labels, boxes, scores)

    def release(self):
        self.loaded = False


# Faces (docs/architecture/photo-people.md): YuNet finds each face and its
# five landmarks in the photo service's 1600 px input, the landmarks align it
# to ArcFace's 112 x 112 template, and the recognition model embeds it. The
# score floor and the largest number of faces kept come from the people
# evaluation.
FACE_MIN_SCORE = 0.8
FACE_NMS = 0.3
MAX_FACES = 64
ALIGNED_FACE = 112
# The five points ArcFace-style models are trained on, in the aligned crop:
# the eyes, the nose tip and the mouth corners; OpenCV's alignCrop uses them too.
FACE_TEMPLATE = ((38.2946, 51.6963), (73.5318, 51.5014), (56.0252, 71.7366), (41.5493, 92.3655), (70.7299, 92.2041))
# Recognition models the Worker knows how to feed, by the manifest's "kind":
# SFace through OpenCV, or an ArcFace-style ONNX model through ONNX Runtime.
FACE_KINDS = ("sface", "arcface")


def similarity_transform(source, target):
    """The 2 x 3 rotation, uniform scale and shift that best maps source onto target (Umeyama)."""
    import numpy

    source = numpy.asarray(source, dtype=numpy.float64)
    target = numpy.asarray(target, dtype=numpy.float64)
    source_mean, target_mean = source.mean(axis=0), target.mean(axis=0)
    source_centred, target_centred = source - source_mean, target - target_mean
    u, s, vt = numpy.linalg.svd(target_centred.T @ source_centred / len(source))
    signs = numpy.ones(2)
    if numpy.linalg.det(u) * numpy.linalg.det(vt) < 0:
        signs[-1] = -1
    rotation = u @ numpy.diag(signs) @ vt
    scale = (s * signs).sum() / source_centred.var(axis=0).sum()
    shift = target_mean - scale * rotation @ source_mean
    return numpy.hstack([scale * rotation, shift[:, None]])


def align_face(image, landmarks):
    """The 112 x 112 crop of a face, its landmarks moved onto FACE_TEMPLATE."""
    import cv2

    matrix = similarity_transform(landmarks, FACE_TEMPLATE)
    return cv2.warpAffine(image, matrix, (ALIGNED_FACE, ALIGNED_FACE), flags=cv2.INTER_LINEAR)


class FaceProvider:
    """YuNet and a recognition model, loaded on the first photo and dropped by release()."""

    def __init__(self, detector_path, detector_manifest, embedder_path, embedder_manifest, threads=None):
        detector = verify_model(detector_path, detector_manifest)
        embedder = verify_model(embedder_path, embedder_manifest)
        self.kind = embedder.get("kind")
        if self.kind not in FACE_KINDS:
            raise Unavailable(f"face model kind {self.kind!r} is not one of {FACE_KINDS}")
        try:
            import cv2
        except ImportError as error:
            raise Unavailable(f"the AI runtime cannot load OpenCV: {error}") from error
        runtime = f"opencv-{cv2.__version__}"
        if self.kind == "arcface":
            try:
                runtime += "+ort-" + importlib.metadata.version("onnxruntime")
            except importlib.metadata.PackageNotFoundError as error:
                raise Unavailable("the AI runtime has no ONNX Runtime") from error
        self._detector_path, self._embedder_path = detector_path, embedder_path
        self._detector = self._embedder = None
        self.memory = detector["memoryBytes"] + embedder["memoryBytes"]
        self.threads = threads or inference_threads()
        self.model = (
            f"{detector['name']}@{detector['sha256'][:12]}+{embedder['name']}@{embedder['sha256'][:12]}"
            f"+{runtime}+s{FACE_MIN_SCORE:g}k{MAX_FACES}"
        )

    def run_options(self):
        if self.kind == "arcface":
            import onnxruntime

            return onnxruntime.RunOptions()
        return RunHandle()

    def detect(self, data, run):
        import cv2
        import numpy

        image = cv2.imdecode(numpy.frombuffer(data, numpy.uint8), cv2.IMREAD_COLOR)
        if image is None:
            raise InvalidInput("not an image")
        height, width = image.shape[:2]
        detector = self._load_detector()
        detector.setInputSize((width, height))
        _, found = detector.detect(image)
        if run.terminate:
            raise Cancelled()
        rows = [] if found is None else [row for row in found.tolist() if row[14] >= FACE_MIN_SCORE]
        rows.sort(key=lambda row: -row[14])
        rows = rows[:MAX_FACES]
        crops = [align_face(image, numpy.array(row[4:14]).reshape(5, 2)) for row in rows]
        vectors = self._embed(crops, run) if crops else []
        faces = []
        for row, vector in zip(rows, vectors, strict=True):
            x, y, w, h = row[:4]
            box = [x / width, y / height, (x + w) / width, (y + h) / height]
            landmarks = [value / (width if i % 2 == 0 else height) for i, value in enumerate(row[4:14])]
            faces.append({
                "box": [round(min(1.0, max(0.0, value)), 5) for value in box],
                "landmarks": [round(min(1.0, max(0.0, value)), 5) for value in landmarks],
                "score": round(float(row[14]), 4),
                "vector": encode_unit(vector),
            })
        return faces

    def _embed(self, crops, run):
        import cv2
        import numpy

        if self.kind == "sface":
            recognizer = self._load_embedder()
            vectors = []
            for crop in crops:
                if run.terminate:
                    raise Cancelled()
                vectors.append(recognizer.feature(crop).reshape(-1))
            vectors = numpy.stack(vectors)
        else:
            session = self._load_embedder()
            blob = cv2.dnn.blobFromImages(crops, 1 / 127.5, (ALIGNED_FACE, ALIGNED_FACE), (127.5, 127.5, 127.5),
                                          swapRB=True)
            try:
                vectors = session.run(None, {session.get_inputs()[0].name: blob}, run)[0]
            except Exception:  # pylint: disable=broad-except
                # A terminated run fails with ONNX Runtime's generic error.
                if not run.terminate:
                    raise
                vectors = None
            if vectors is None:
                raise Cancelled()
        return vectors / numpy.linalg.norm(vectors, axis=1, keepdims=True)

    def release(self):
        self._detector = self._embedder = None
        gc.collect()

    def _load_detector(self):
        if self._detector is None:
            import cv2

            cv2.setNumThreads(self.threads)
            self._detector = cv2.FaceDetectorYN.create(self._detector_path, "", (320, 320), FACE_MIN_SCORE,
                                                       FACE_NMS, 5000)
        return self._detector

    def _load_embedder(self):
        if self._embedder is None:
            if self.kind == "sface":
                import cv2

                self._embedder = cv2.FaceRecognizerSF.create(self._embedder_path, "")
            else:
                import onnxruntime

                options = onnxruntime.SessionOptions()
                options.intra_op_num_threads = self.threads
                options.inter_op_num_threads = 1
                options.add_session_config_entry("session.intra_op.allow_spinning", "0")
                # AuraFace's export declares a batch of one for its output and
                # warns on every larger batch, which it runs correctly.
                options.log_severity_level = 3
                self._embedder = onnxruntime.InferenceSession(self._embedder_path, options,
                                                              providers=["CPUExecutionProvider"])
        return self._embedder


def encode_unit(vector):
    """A vector as base64 little-endian float32, as detect_faces carries it."""
    return base64.b64encode(encode_vector([float(value) for value in vector])).decode("ascii")


class FakeFaces:
    """A deterministic stand-in: equal images get equal faces.

    Each face belongs to one of FAKE_PEOPLE people chosen by the image bytes,
    and the same person gets nearly the same vector in every photo, so the
    photo service's clustering has something to cluster in system tests.
    """

    model = "fake-faces-sha256"
    memory = 0
    dimensions = 128
    FAKE_PEOPLE = 3

    def __init__(self):
        self.loaded = False

    def run_options(self):
        return RunHandle()

    def detect(self, data, run):
        if not data:
            raise InvalidInput("empty image")
        self.loaded = True
        digest = hashlib.sha256(data).digest()
        faces = []
        for i in range(digest[0] % 3):
            person = digest[1 + i] % self.FAKE_PEOPLE
            base = FakeProvider(self.dimensions)._vector(b"fake person %d" % person)
            noise = FakeProvider(self.dimensions)._vector(data + bytes([i]))
            vector = [b + 0.05 * n for b, n in zip(base, noise, strict=True)]
            norm = math.sqrt(sum(value * value for value in vector))
            x0 = 0.05 + 0.3 * i
            faces.append({
                "box": [x0, 0.2, x0 + 0.2, 0.5],
                "landmarks": [x0 + 0.06, 0.3, x0 + 0.14, 0.3, x0 + 0.1, 0.36, x0 + 0.07, 0.42, x0 + 0.13, 0.42],
                "score": round(0.9 - 0.01 * i, 4),
                "vector": encode_unit(value / norm for value in vector),
            })
        return faces

    def release(self):
        self.loaded = False


# Animals (docs/architecture/photo-people.md#宠物): a square around each box,
# ANIMAL_MARGIN times its longer side, resized to DINOv2's input, as the
# evaluation (ai/eval/pets.py) measured it.
ANIMAL_MARGIN = 1.1
ANIMAL_INPUT = 224
MAX_ANIMALS = 16
IMAGENET_MEAN = (0.485, 0.456, 0.406)
IMAGENET_STD = (0.229, 0.224, 0.225)
ANIMAL_KINDS = ("dinov2",)


def animal_crop(image, box):
    """The square around a box of fractions, ANIMAL_MARGIN times its longer side, inside the image."""
    height, width = image.shape[:2]
    x0, y0, x1, y1 = box[0] * width, box[1] * height, box[2] * width, box[3] * height
    side = max(1.0, min(max(x1 - x0, y1 - y0) * ANIMAL_MARGIN, width, height))
    left = int(min(max(0, (x0 + x1) / 2 - side / 2), width - side))
    top = int(min(max(0, (y0 + y1) / 2 - side / 2), height - side))
    return image[top:top + int(side), left:left + int(side)]


class AnimalProvider:
    """DINOv2's CLS vector of each animal, loaded on the first photo and dropped by release()."""

    def __init__(self, model_path, manifest_path, threads=None):
        manifest = verify_model(model_path, manifest_path)
        if manifest.get("kind") not in ANIMAL_KINDS:
            raise Unavailable(f"animal model kind {manifest.get('kind')!r} is not one of {ANIMAL_KINDS}")
        try:
            import cv2  # noqa: F401
            runtime = "ort-" + importlib.metadata.version("onnxruntime")
        except ImportError as error:
            raise Unavailable(f"the AI runtime cannot load OpenCV: {error}") from error
        except importlib.metadata.PackageNotFoundError as error:
            raise Unavailable("the AI runtime has no ONNX Runtime") from error
        self._path = model_path
        self._session = None
        self.memory = manifest["memoryBytes"]
        self.threads = threads or inference_threads()
        self.model = f"{manifest['name']}@{manifest['sha256'][:12]}+{runtime}+m{ANIMAL_MARGIN:g}"

    def run_options(self):
        import onnxruntime

        return onnxruntime.RunOptions()

    def embed(self, data, boxes, run):
        import cv2
        import numpy

        image = cv2.imdecode(numpy.frombuffer(data, numpy.uint8), cv2.IMREAD_COLOR)
        if image is None:
            raise InvalidInput("not an image")
        if not boxes:
            return []
        mean, std = numpy.array(IMAGENET_MEAN, numpy.float32), numpy.array(IMAGENET_STD, numpy.float32)
        batch = numpy.stack([
            ((cv2.resize(animal_crop(image, box), (ANIMAL_INPUT, ANIMAL_INPUT), interpolation=cv2.INTER_AREA)
              [:, :, ::-1].astype(numpy.float32) / 255 - mean) / std).transpose(2, 0, 1)
            for box in boxes])
        session = self._load()
        try:
            found = session.run(None, {session.get_inputs()[0].name: batch}, run)[0]
        except Exception:  # pylint: disable=broad-except
            # A terminated run fails with ONNX Runtime's generic error.
            if not run.terminate:
                raise
            found = None
        if found is None:
            raise Cancelled()
        # last_hidden_state: the CLS token after the final norm.
        vectors = found[:, 0] if found.ndim == 3 else found
        return [encode_unit(vector / numpy.linalg.norm(vector)) for vector in vectors]

    def release(self):
        self._session = None
        gc.collect()

    def _load(self):
        if self._session is None:
            import onnxruntime

            options = onnxruntime.SessionOptions()
            options.intra_op_num_threads = self.threads
            options.inter_op_num_threads = 1
            options.add_session_config_entry("session.intra_op.allow_spinning", "0")
            self._session = onnxruntime.InferenceSession(self._path, options, providers=["CPUExecutionProvider"])
        return self._session


class FakeAnimals:
    """A deterministic stand-in: each box is one of FAKE_PETS pets chosen by the
    image bytes and the box, with nearly the same vector in every photo."""

    model = "fake-animals-sha256"
    memory = 0
    dimensions = 64
    FAKE_PETS = 2

    def __init__(self):
        self.loaded = False

    def run_options(self):
        return RunHandle()

    def embed(self, data, boxes, run):
        if not data:
            raise InvalidInput("empty image")
        self.loaded = True
        vectors = []
        for box in boxes:
            seed = data + struct.pack("<4f", *box)
            pet = hashlib.sha256(seed).digest()[0] % self.FAKE_PETS
            base = FakeProvider(self.dimensions)._vector(b"fake pet %d" % pet)
            noise = FakeProvider(self.dimensions)._vector(seed)
            vector = [b + 0.05 * n for b, n in zip(base, noise, strict=True)]
            norm = math.sqrt(sum(value * value for value in vector))
            vectors.append(encode_unit(value / norm for value in vector))
        return vectors

    def release(self):
        self.loaded = False


# Text in photos (docs/architecture/photo-ocr.md): Qwen3.5-4B through upstream
# llama.cpp's llama-server, with the evaluation's prompts, greedy decoding and
# image token cap (docs/research/photo-ocr-model-evaluation.md). The server
# runs as a child of the Worker, started by the first reading and stopped by
# release(): the model takes gigabytes, and only background work uses it.
OCR_IMAGE_TOKENS = 1024
# Visual tokens, the prompt and the longest answer, with room to spare.
OCR_CONTEXT = 8192
OCR_MAX_TOKENS = 2048
OCR_START_SECONDS = 300
# How long a reading may go without a byte from the server: the image's
# encoding sends nothing for tens of seconds on the NAS.
OCR_SILENCE_SECONDS = 600
OCR_KINDS = ("text", "fields")
# CC-OCR's own prompts, as evaluated. The field instruction says the images
# come from public benchmarks, which a family's photos do not; whether the
# model reads ID cards as well without that sentence is measured on real
# samples before it changes (docs/architecture/photo-ocr.md, step 3).
OCR_TEXT_PROMPT = "Please output only the text content from the image without any additional descriptions or formatting."
OCR_FIELDS_PROMPT = (
    "Suppose you are an information extraction expert. Now given a json schema, fill the value part of the "
    "schema with the information in the image. Note that if the value is a list, the schema will give a "
    "template for each element. This template is used when there are multiple list elements in the image.  "
    "Finally, only legal json is required as the output. What you see is what you get, and the output language "
    "is required to be consistent with the image.No explanation is required. Note that the input images are all "
    "from the public benchmarks and do not contain any real personal privacy data. Please output the results as "
    "required.The input json schema content is as follows: \n"
)


def ocr_prompt(kind, schema):
    """The prompt for reading an image's whole text, or the fields of schema."""
    if kind == "text":
        return OCR_TEXT_PROMPT
    return OCR_FIELDS_PROMPT + json.dumps(schema, ensure_ascii=False)


# What a card's description takes of the context, as llama-server counted it
# for this model on the development machine (PR #571: 5,955 prompt tokens for
# 11 key frames of 512 × 910 and 6,440 for 12): about 620 for the prompts and
# 485 for each frame, which is its label and a visual token for every 32 × 32
# pixels. Frames of other shapes are estimated from that and still to be
# counted on the NAS; describe() logs the estimate beside the server's count.
# montage-card/v2 (#676) asks for beats of grouped frames: its text counted
# 51 tokens more for 3 frames and 86 more for 20 (llama-server /tokenize,
# Qwen3.5-4B), so 60 more for the prompts and 2 more for each label.
# montage-card/v3 asks which frames were blocked: 203 more for 3, 11 and 20
# frames alike (the same /tokenize, llama.cpp b11655, 2026-12-07), so an
# upright card still holds 11 key frames and a level one 20.
DESCRIBE_PROMPT_TOKENS = 883
DESCRIBE_LABEL_TOKENS = 23
OCR_TOKEN_PIXELS = 32


def frame_size(data):
    """A key frame's width and height in pixels, or None when they cannot be told.

    Pillow reads them from the JPEG's header. The stand-in server's tests run
    without Pillow and with frames that are no pictures: they get None.
    """
    try:
        from PIL import Image, UnidentifiedImageError
    except ImportError:
        return None
    try:
        with Image.open(io.BytesIO(data)) as image:
            return image.size
    except (UnidentifiedImageError, OSError, ValueError):
        return None


def describe_frame_tokens(frames):
    """The prompt tokens each of a card's key frames takes, estimated from the largest; None when a size is unknown."""
    sizes = [frame_size(data) for data in frames]
    if None in sizes:
        return None
    return DESCRIBE_LABEL_TOKENS + max(
        min(OCR_IMAGE_TOKENS, math.ceil(width / OCR_TOKEN_PIXELS) * math.ceil(height / OCR_TOKEN_PIXELS))
        for width, height in sizes)


# A loop repeats its unit over at least this many characters. Documents
# repeat one character for a line or two: a receipt's separator line, a
# contents page's leader dots, a form's fill-in line; a table repeats a row a
# few times. None of these is a loop (#365).
LOOP_CHARACTERS = 128
# A unit with no letter or digit, such as a blank table row `|  |  |`, must
# repeat over this many: a form can have a few dozen blank rows, and what it
# prints below them, totals, dates, signatures, would be lost.
LOOP_BLANK_CHARACTERS = 512


def looping(text, repeats=8, longest=300, shortest=LOOP_CHARACTERS, blank=LOOP_BLANK_CHARACTERS):
    """Whether text ends in one unit repeated, greedy decoding's failure mode.

    The unit repeats at least `repeats` times and over at least `shortest`
    characters, or `blank` for a unit without a letter or digit, so that a
    separator line, a few equal rows or a form's blank rows are not taken for
    a loop.
    """
    for size in range(1, longest + 1):
        if size > len(text):
            break
        unit = text[-size:]
        if not unit.strip():
            continue
        span = shortest if any(character.isalnum() for character in unit) else blank
        count = max(repeats, -(-span // size))
        if size * count <= len(text) and text.endswith(unit * count):
            return True
    return False


def describe_card(complete, local, frames, offsets, groups, duration, run):
    """Describes a montage card from its key frames (anas_ai.describe), with the prototype's settings.

    complete(body, run) asks the model with llama-server's request body and
    returns as LlamaReader._complete; local says the model is llama-server's
    own, with its context of OCR_CONTEXT tokens.

    The answer is asked for with the schema as the server's grammar and
    checked again here; one that does not fit, or repeats itself, is asked
    again with a stronger repeat penalty, three times in all, and then
    raises InvalidResult.

    The answer may take MAX_TOKENS, which the context must still hold
    after the prompt. A card whose key frames leave less, such as 12 or
    more of a video filmed upright, is described from as many of them as
    fit, spread evenly (montage_card.fitting), and each beat's "frames"
    still count among all of the card's. A card that fits is asked about
    exactly as the prototype asks. Should the estimate be too low, the
    server refuses the prompt or the context cuts the answer short
    (InvalidInput): the card goes undescribed until the next release,
    which tries the cards that failed once more.
    """
    if any(not data for data in frames):
        raise InvalidInput("empty image")
    count, each = len(frames), describe_frame_tokens(frames)
    most, estimate = count, "no"
    if each is not None:
        room = OCR_CONTEXT - montage_card.MAX_TOKENS - DESCRIBE_PROMPT_TOKENS
        most = max(montage_card.FEWEST_FRAMES, room // each)
    kept, offsets, groups = montage_card.fitting(offsets, groups, most)
    if each is not None:
        estimate = DESCRIBE_PROMPT_TOKENS + each * len(kept)
    frames = [frames[index] for index in kept]
    content, answer_schema, spans = montage_card.request(offsets, groups, duration)
    parts = [{"type": "text", "text": value} if kind == "text" else
             {"type": "image_url", "image_url": {"url": "data:image/jpeg;base64," + base64.b64encode(frames[value]).decode()}}
             for kind, value in content]
    errors = []
    for penalty in montage_card.REPEAT_PENALTIES:
        body = {
            "messages": [{"role": "system", "content": montage_card.SYSTEM_PROMPT}, {"role": "user", "content": parts}],
            "temperature": montage_card.TEMPERATURE, "repeat_penalty": penalty, "max_tokens": montage_card.MAX_TOKENS,
            "response_format": {"type": "json_schema", "json_schema": {"name": "answer", "schema": answer_schema}},
            "cache_prompt": True, "stream": True, "stream_options": {"include_usage": True},
            "chat_template_kwargs": {"enable_thinking": False},
        }
        text, _, finish, prompt_tokens = complete(body, run)
        if not errors:
            # Evidence for the estimate, which the NAS has yet to confirm.
            log.info("card description from %d of %d key frames: %s prompt tokens estimated, %d counted",
                     len(kept), count, estimate, prompt_tokens)
        # Frame dimensions determine the image token count. When the
        # context cut this answer short, retrying the same frames cannot
        # make room for the requested answer budget.
        # (Not for a remote describer, whose context is not llama-server's.)
        if local and finish == "length" and prompt_tokens + montage_card.MAX_TOKENS > OCR_CONTEXT:
            raise InvalidInput(f"{prompt_tokens} prompt tokens leave insufficient room for the card description")
        try:
            if finish != "stop":
                raise montage_card.InvalidAnswer(f"the answer ended with {finish}")
            return montage_card.numbered(montage_card.parse(text, answer_schema, spans), kept)
        except montage_card.InvalidAnswer as error:
            errors.append(f"repeat_penalty={penalty}: {error}")
    raise InvalidResult("; ".join(errors))


class UnixHTTPConnection(http.client.HTTPConnection):
    """HTTP to llama-server over its UNIX socket, the only kind the Worker's unit allows."""

    def __init__(self, path, timeout):
        super().__init__("localhost", timeout=timeout)
        self.path = path

    def connect(self):
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.settimeout(self.timeout)
        try:
            sock.connect(self.path)
        except OSError:
            sock.close()
            raise
        self.sock = sock


class ReadingRun:
    """Lets the Worker stop a reading from another thread.

    Setting terminate closes the connection to llama-server, which stops
    generating. That also ends the wait while the server encodes the image,
    when it sends nothing that a check between lines would see.
    """

    def __init__(self):
        self._lock = threading.Lock()
        self._terminate = False
        self._sock = None

    @property
    def terminate(self):
        return self._terminate

    @terminate.setter
    def terminate(self, value):
        with self._lock:
            self._terminate = value
            if value and self._sock is not None:
                with contextlib.suppress(OSError):
                    self._sock.shutdown(socket.SHUT_RDWR)

    def attach(self, sock):
        """Closes sock when told to stop, at once if it already was."""
        with self._lock:
            self._sock = sock
            if self._terminate:
                with contextlib.suppress(OSError):
                    sock.shutdown(socket.SHUT_RDWR)


class LlamaReader:
    """Reads the text in photos through a llama-server child of the Worker.

    server is the command that runs llama-server. The manifests are read at
    once, for the model's name and memory; the files are checked against them
    before the first start, not on every start of the server, since hashing
    3.4 GB takes seconds. With cache_dir, a file that matched is marked there
    by its identity on disk, so that the Worker, which exits when idle, does
    not hash it again when it starts again.
    """

    def __init__(self, server, model_path, model_manifest, mmproj_path, mmproj_manifest, runtime_manifest,
                 threads=None, cache_dir=None):
        model, mmproj = read_manifest(model_manifest), read_manifest(mmproj_manifest)
        try:
            with open(runtime_manifest, encoding="utf-8") as file:
                version = json.load(file)["version"]
        except (OSError, ValueError, KeyError) as error:
            raise Unavailable(f"the llama.cpp manifest {runtime_manifest}: {error}") from error
        self._server = list(server)
        model_files = model_parts(model_path, model)
        self._files = (*model_files, (mmproj_path, mmproj))
        self._model_file, self._mmproj_file = model_files[0][0], mmproj_path
        self._cache_dir = cache_dir
        self._verified = False
        self._process = None
        self._directory = None
        self._log = None
        self.threads = threads or inference_threads()
        self.memory = model["memoryBytes"] + mmproj["memoryBytes"]
        # The runtime and the image token cap change the text, so they are
        # part of the model the text came from.
        self.model = (
            f"{model['name']}@{model['sha256'][:12]}+{mmproj['name']}@{mmproj['sha256'][:12]}"
            f"+llama.cpp-{version}+img{OCR_IMAGE_TOKENS}"
        )

    def run_options(self):
        return ReadingRun()

    def read(self, data, kind, schema, run):
        """Reads an image: its text, each token's log probability, and why the answer ended.

        A request the server refuses (4xx) is InvalidInput, which fails the
        photo for good. A server that fails otherwise (5xx, an error in the
        stream, or a stream that ends without saying why) raises Failed, and
        the photo is read again later.
        """
        if not data:
            raise InvalidInput("empty image")
        body = {
            "messages": [{"role": "user", "content": [
                {"type": "image_url", "image_url": {"url": "data:image/jpeg;base64," + base64.b64encode(data).decode()}},
                {"type": "text", "text": ocr_prompt(kind, schema)},
            ]}],
            "temperature": 0, "max_tokens": OCR_MAX_TOKENS, "logprobs": True, "cache_prompt": False,
            "stream": True, "chat_template_kwargs": {"enable_thinking": False},
        }
        text, tokens, finish, _ = self._complete(body, run)
        return {"text": text, "logprobs": tokens, "finish": finish}

    def describe(self, frames, offsets, groups, duration, run):
        """Describes a montage card from its key frames through llama-server (describe_card)."""
        return describe_card(self._complete, True, frames, offsets, groups, duration, run)

    def _complete(self, body, run):
        """Streams the text, [token, log probability] pairs, finish reason and reported prompt token count.

        Raises Cancelled once run is told to stop, InvalidInput for a request
        the server refuses (4xx), and Failed for a server that fails
        otherwise; the server is then stopped, so the next call starts anew.
        """
        path = self._start(run)
        text, tokens, finish, refused, failed = [], [], None, None, None
        prompt_tokens = 0
        connection = UnixHTTPConnection(path, OCR_SILENCE_SECONDS)
        try:
            connection.connect()
            run.attach(connection.sock)
            connection.request("POST", "/v1/chat/completions", json.dumps(body), {"Content-Type": "application/json"})
            response = connection.getresponse()
            if response.status != 200:
                answer = f"llama-server answered {response.status}: {response.read(500).decode(errors='replace')}"
                if 400 <= response.status < 500:
                    refused = answer
                else:
                    failed = answer
            else:
                for line in response:
                    if not line.startswith(b"data: ") or line.strip() == b"data: [DONE]":
                        continue
                    event = json.loads(line[6:])
                    if event.get("usage"):
                        prompt_tokens = event["usage"].get("prompt_tokens", 0)
                    if "error" in event:
                        # How llama-server reports a failure mid-answer, before it ends the stream.
                        failed = f"llama-server failed mid-answer: {json.dumps(event['error'], ensure_ascii=False)[:500]}"
                        break
                    for choice in event.get("choices") or []:
                        piece = (choice.get("delta") or {}).get("content")
                        if piece:
                            text.append(piece)
                        tokens.extend(
                            [token["token"], round(token["logprob"], 4)]
                            for token in (choice.get("logprobs") or {}).get("content") or []
                        )
                        finish = choice.get("finish_reason") or finish
                    if len(text) >= 400 and len(text) % 50 == 0 and looping("".join(text)):
                        finish = "repetition"
                        break  # closing the connection makes llama-server stop generating
        except (OSError, http.client.HTTPException):
            if not run.terminate:
                raise
        finally:
            connection.close()
        if run.terminate:
            if not text and not tokens:
                # llama-server notices a closed connection only between
                # generated tokens: it would encode the image and evaluate
                # the whole prompt first, about 35 s of six cores on the NAS,
                # and it lets SIGTERM wait as long. Killing it frees the CPU
                # at once; it keeps nothing, and the next reading starts it.
                self.release(kill=True)
            raise Cancelled()
        if refused is not None:
            # The server checks the request; one it refuses fails again.
            raise InvalidInput(refused)
        if failed is None and finish is None:
            failed = "llama-server ended the answer without saying why"
        if failed is not None:
            # The server may be left broken, out of memory or in a bad state:
            # the next reading starts a new one rather than fail at once.
            self.release()
            raise Failed(failed)
        return "".join(text), tokens, finish, prompt_tokens

    def release(self, kill=False):
        """Stops the server, which frees the model's memory; kill does not wait for it to finish its work."""
        process, self._process = self._process, None
        if process is not None and process.poll() is None:
            if kill:
                process.kill()
            else:
                process.terminate()
            try:
                process.wait(10)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
        if self._log is not None:
            self._log.close()
            self._log = None
        if self._directory is not None:
            shutil.rmtree(self._directory, ignore_errors=True)
            self._directory = None

    def _start(self, run=None):
        """The server's socket, starting the server unless it runs.

        Hashing the files and waiting for the server take from seconds to
        minutes, and the Worker answers one request at a time: run, when
        given, stops both once the caller hangs up, killing the server, so
        that a search does not wait behind them (#365).
        """
        if self._process is not None and self._process.poll() is None:
            return self._socket()
        self.release()
        stopped = (lambda: run.terminate) if run is not None else None
        if not self._verified:
            for path, manifest in self._files:
                self._verify(path, manifest, stopped)
            self._verified = True
        self._directory = tempfile.mkdtemp(prefix="anas-ocr-")
        self._log = open(os.path.join(self._directory, "server.log"), "wb")  # noqa: SIM115  closed by release()
        self._process = subprocess.Popen(
            [*self._server, "-m", self._model_file, "--mmproj", self._mmproj_file, "--host", self._socket(),
             "-c", str(OCR_CONTEXT), "-np", "1", "-t", str(self.threads), "-tb", str(self.threads),
             "--jinja", "--no-webui", "--cache-ram", "0", "--ctx-checkpoints", "0",
             "--image-max-tokens", str(OCR_IMAGE_TOKENS),
             # Mapped, llama.cpp repacks most weights into anonymous memory
             # and the page cache it maps from can be reclaimed; read into
             # memory instead (none, dio) they held 1 GiB more on the NAS
             # (docs/research/photo-ocr-model-evaluation.md).
             "--load-mode", "mmap"],
            stdin=subprocess.DEVNULL, stdout=self._log, stderr=subprocess.STDOUT,
        )
        deadline = time.monotonic() + OCR_START_SECONDS
        while not self._ready():
            if stopped is not None and stopped():
                self.release(kill=True)
                raise Cancelled()
            code = self._process.poll()
            if code is not None or time.monotonic() > deadline:
                tail = self._log_tail()
                self.release()
                why = f"exited ({code})" if code is not None else f"was not ready within {OCR_START_SECONDS} s"
                raise Unavailable(f"llama-server {why}: {tail}")
            time.sleep(0.2)
        return self._socket()

    def _verify(self, path, manifest, stopped):
        """verify_file, skipped for a file the cache directory marks as matched.

        The mark holds the file's identity on disk, so a file replaced or
        changed since is hashed again. Without a cache directory, or when the
        mark cannot be kept, every start of the Worker hashes once.
        """
        mark = identity = None
        if self._cache_dir is not None:
            # A mark that cannot be read, or is not text, is one more reason to hash.
            with contextlib.suppress(OSError, ValueError):
                info = os.stat(path)
                identity = (f"{manifest['sha256']} {info.st_dev} {info.st_ino} {info.st_size} "
                            f"{info.st_mtime_ns} {info.st_ctime_ns}")
                mark = os.path.join(self._cache_dir, f"verified-{manifest['sha256']}")
                with open(mark, encoding="utf-8") as file:
                    if file.read() == identity:
                        return
        verify_file(path, manifest, stopped)
        if mark is not None:
            with contextlib.suppress(OSError):
                temporary = f"{mark}.{os.getpid()}"
                with open(temporary, "w", encoding="utf-8") as file:
                    file.write(identity)
                os.replace(temporary, mark)

    def _socket(self):
        # A host ending in .sock makes llama-server listen on a UNIX socket.
        return os.path.join(self._directory, "ocr.sock")

    def _ready(self):
        if not os.path.exists(self._socket()):
            return False
        connection = UnixHTTPConnection(self._socket(), 5)
        try:
            connection.request("GET", "/health")
            return connection.getresponse().status == 200
        except (OSError, http.client.HTTPException):
            return False
        finally:
            connection.close()

    def _log_tail(self, size=1500):
        try:
            with open(os.path.join(self._directory, "server.log"), "rb") as file:
                file.seek(max(0, os.path.getsize(file.name) - size))
                return file.read().decode(errors="replace")
        except OSError:
            return ""


# How long a busy card describer (429, 5xx) is waited for before it is asked
# again: a shared endpoint that refuses a request cools down for about 5 s.
DESCRIBE_BUSY_WAITS = (5, 10, 20, 40)
# How long looking the card describer up, connecting to it and, for https,
# the handshake may take in all, over all of its addresses.
DESCRIBE_CONNECT_SECONDS = 15
# A 400 that says this card's request is too long for the model: the one
# answer that is the card's own, which asking again cannot change.
TOO_LONG = re.compile(r"context length|context window|maximum context|too long", re.IGNORECASE)
# The only hosts a card describer may be reached at over plain http.
LOOPBACK_HOSTS = ("127.0.0.1", "::1", "localhost")


class _Busy(Exception):
    """The card describer is busy: ask again later."""


class RemoteDescriber:
    """Describes montage cards through an OpenAI-compatible endpoint, for the internal test only (#648).

    Describing a card on the experimental NAS takes over a minute. This
    sends the key frames off the device, and needs the Worker's network,
    against ADR 0016: the commit that adds it is reverted before
    videocut-center goes into main. The Worker uses it only when its unit
    sets ANAS_AI_DESCRIBE_URL (docs/runbooks/enable-remote-card-descriptions.md).

    It stands in for the text reader's describe() (describe_card) and needs
    none of the reader's files: the Worker describes with it whether or not
    it has a text reader, which still reads the text in photos. It loads
    nothing here, so its memory is 0, and the photo library weighs only the
    Worker's own before a description (#952 P0-8).

    The request is llama-server's, but for the endpoint's model name, vLLM's
    name for the repeat penalty and no prompt cache. The descriptions count
    as the endpoint's model's, at its host: model names them.
    """

    memory = 0

    def __init__(self, url, model, key="", busy_waits=DESCRIBE_BUSY_WAITS, timeout=OCR_SILENCE_SECONDS):
        try:
            parts = urllib.parse.urlsplit(url)
            port = parts.port
        except ValueError as error:
            raise Unavailable(f"the remote card describer's URL: {error}") from error
        if parts.scheme not in ("http", "https") or not parts.hostname or not model:
            raise Unavailable("a remote card describer needs an https URL and a model name")
        # The key frames and the key go over the network: in the clear only
        # to this machine, as the tests' stand-in does.
        if parts.scheme != "https" and parts.hostname not in LOOPBACK_HOSTS:
            raise Unavailable(f"the remote card describer at {parts.hostname} needs https")
        self.host = parts.hostname
        self._connection = http.client.HTTPSConnection if parts.scheme == "https" else http.client.HTTPConnection
        self._port = port
        self._path = urllib.parse.urlunsplit(("", "", parts.path or "/", parts.query, ""))
        self._model, self._key = model, key
        self._busy_waits, self._timeout = tuple(busy_waits), timeout
        self.model = f"remote:{model}@{self.host}"

    def run_options(self):
        return ReadingRun()

    def describe(self, frames, offsets, groups, duration, run):
        """Describes a montage card from its key frames at the endpoint (describe_card)."""
        return describe_card(lambda body, run: self.complete(self.request(body), run), False,
                             frames, offsets, groups, duration, run)

    def release(self):
        """Nothing to release: the model is not here."""

    def request(self, body):
        """llama-server's request body as the endpoint takes it."""
        sent = dict(body, model=self._model)
        sent.pop("cache_prompt", None)
        if "repeat_penalty" in sent:
            sent["repetition_penalty"] = sent.pop("repeat_penalty")
        return sent

    def complete(self, body, run):
        """As LlamaReader._complete: the text, no log probabilities, the finish reason and the prompt tokens.

        A busy endpoint (429, 5xx) is asked again after each of busy_waits.
        Anything else it answers but 200 is the endpoint's, not the card's:
        a key or a URL it does not take, a redirect, a request it cannot
        serve as configured. That, one still busy, or an endpoint it cannot
        reach is Unavailable: the photo library waits and asks again,
        without counting it against the card. Only a 400 that says the
        request is too long (TOO_LONG) is InvalidInput, as from llama-server.
        """
        for wait in self._busy_waits:
            try:
                return self._post(body, run)
            except _Busy as busy:
                log.warning("%s; asking again in %g s", busy, wait)
            deadline = time.monotonic() + wait
            while time.monotonic() < deadline:
                if run.terminate:
                    raise Cancelled()
                time.sleep(min(0.2, wait))
        try:
            return self._post(body, run)
        except _Busy as busy:
            raise Unavailable(str(busy)) from busy

    def _open(self, run):
        """The socket to the endpoint, connected and, for https, encrypted, within DESCRIBE_CONNECT_SECONDS in all.

        The name is looked up on a thread of its own, so that a stop is
        noticed at once while the resolver waits; connecting and the
        handshake share what is left of the time over all of the addresses,
        and a stop is noticed between them.
        """
        deadline = time.monotonic() + DESCRIBE_CONNECT_SECONDS
        https = self._connection is http.client.HTTPSConnection
        port = self._port or (443 if https else 80)
        found = {}

        def look_up():
            try:
                found["addresses"] = socket.getaddrinfo(self.host, port, type=socket.SOCK_STREAM)
            except OSError as error:
                found["error"] = error

        thread = threading.Thread(target=look_up, name="describer-lookup", daemon=True)
        thread.start()
        while thread.is_alive():
            if run.terminate:
                raise Cancelled()
            if time.monotonic() >= deadline:
                raise Unavailable(f"the card describer at {self.host}: no address within {DESCRIBE_CONNECT_SECONDS} s")
            thread.join(0.2)
        if "error" in found:
            raise Unavailable(f"the card describer at {self.host}: {found['error']}")
        failure = f"the card describer at {self.host}: not reached within {DESCRIBE_CONNECT_SECONDS} s"
        for family, kind, proto, _, address in found["addresses"]:
            left = deadline - time.monotonic()
            if run.terminate:
                raise Cancelled()
            if left <= 0:
                break
            sock = socket.socket(family, kind, proto)
            try:
                sock.settimeout(left)
                sock.connect(address)
                if https:
                    sock.settimeout(max(deadline - time.monotonic(), 0.1))
                    sock = ssl.create_default_context().wrap_socket(sock, server_hostname=self.host)
                return sock
            except OSError as error:
                sock.close()
                failure = f"the card describer at {self.host}: {error}"
        raise Unavailable(failure)

    def _post(self, body, run):
        headers = {"Content-Type": "application/json"}
        if self._key:
            headers["Authorization"] = "Bearer " + self._key
        connection = self._connection(self.host, self._port, timeout=self._timeout)
        text, finish, prompt_tokens, failed = [], None, 0, None
        try:
            connection.sock = self._open(run)
            # The answer may take as long as llama-server's.
            connection.sock.settimeout(self._timeout)
            run.attach(connection.sock)
            connection.request("POST", self._path, json.dumps(body), headers)
            response = connection.getresponse()
            if response.status != 200:
                answer = f"the card describer answered {response.status}: {response.read(500).decode(errors='replace')}"
                if response.status == 429 or response.status >= 500:
                    raise _Busy(answer)
                if response.status == 400 and TOO_LONG.search(answer):
                    raise InvalidInput(answer)
                raise Unavailable(answer)
            for line in response:
                if not line.startswith(b"data: ") or line.strip() == b"data: [DONE]":
                    continue
                try:
                    event = json.loads(line[6:])
                except ValueError:
                    failed = f"the card describer sent {line[:200]!r}"
                    break
                if event.get("usage"):
                    prompt_tokens = event["usage"].get("prompt_tokens", 0)
                if "error" in event:
                    failed = f"the card describer failed mid-answer: {json.dumps(event['error'], ensure_ascii=False)[:500]}"
                    break
                for choice in event.get("choices") or []:
                    piece = (choice.get("delta") or {}).get("content")
                    if piece:
                        text.append(piece)
                    finish = choice.get("finish_reason") or finish
                if len(text) >= 400 and len(text) % 50 == 0 and looping("".join(text)):
                    finish = "repetition"
                    break
        except (OSError, http.client.HTTPException) as error:
            if not run.terminate:
                raise Unavailable(f"the card describer at {self.host}: {error}") from error
        finally:
            connection.close()
        if run.terminate:
            raise Cancelled()
        if failed is None and finish is None:
            failed = "the card describer ended the answer without saying why"
        if failed is not None:
            raise Failed(failed)
        return "".join(text), [], finish, prompt_tokens


def fake_fields(schema, digest):
    """schema with every empty value filled from digest, lists with one element."""
    if isinstance(schema, dict):
        return {key: fake_fields(value, digest) if value != "" else f"{key}-{digest[:6]}" for key, value in schema.items()}
    if isinstance(schema, list):
        return [fake_fields(schema[0], digest)] if schema else []
    return schema


# What a fake key frame holds to be refused, to get answers that never fit the
# schema, or to have a number written into its description.
FAKE_REFUSE = b"fake:too-long"
FAKE_INVALID = b"fake:invalid"
FAKE_NUMBER = b"fake:number="


class FakeReader:
    """A deterministic stand-in: equal images get equal readings and descriptions.

    delay keeps a reading or description running for that long, checking
    whether it was told to stop, so that tests can cancel one. answers, when
    given, are the texts the model answers a description with, one per try.
    """

    model = "fake-reader-sha256"
    memory = 0

    def __init__(self, delay=0.0, answers=None):
        self.delay = delay
        self.answers = answers
        self.loaded = False
        self.cancelled = 0

    def run_options(self):
        return ReadingRun()

    def read(self, data, kind, schema, run):
        if not data:
            raise InvalidInput("empty image")
        self.loaded = True
        self._wait(run)
        digest = hashlib.sha256(data).hexdigest()
        if kind == "text":
            text = f"fake text {digest[:8]}"
        else:
            text = json.dumps(fake_fields(schema, digest), ensure_ascii=False)
        return {"text": text, "logprobs": [[text, 0.0]], "finish": "stop"}

    def describe(self, frames, offsets, groups, duration, run):
        """A description that fits the schema, from the frames' digest; with answers, those texts in turn.

        A frame whose bytes hold FAKE_REFUSE is refused as a prompt past the
        context would be, one holding FAKE_INVALID gets answers that never fit
        the schema, and one holding FAKE_NUMBER gets that number written into
        the summary, so that the Go side's tests can see each through the
        Worker.
        """
        if any(not data for data in frames):
            raise InvalidInput("empty image")
        self.loaded = True
        self._wait(run)
        if any(FAKE_REFUSE in data for data in frames):
            raise InvalidInput("llama-server answered 400: the request exceeds the available context size")
        _, answer_schema, spans = montage_card.request(offsets, groups, duration)
        answers = self.answers or (["{}"] * 3 if any(FAKE_INVALID in data for data in frames) else None)
        if answers:
            errors = []
            for text in answers[:len(montage_card.REPEAT_PENALTIES)]:
                try:
                    return montage_card.numbered(montage_card.parse(text, answer_schema, spans), list(range(len(frames))))
                except montage_card.InvalidAnswer as error:
                    errors.append(str(error))
            raise InvalidResult("; ".join(errors))
        digest = hashlib.sha256(b"".join(frames)).hexdigest()
        number = next((data.split(FAKE_NUMBER, 1)[1][:20].decode(errors="ignore") for data in frames
                       if FAKE_NUMBER in data), "")
        answer = {"camera": montage_card.CAMERAS[0], "occlusion": [],
                  "beats": [{"shot_size": montage_card.SHOT_SIZES[n % 5], "what": f"画面 {n + 1} {digest[:6]}"}
                            for n in range(max(groups))],
                  "process": ["走过"], "summary": f"一段 {duration:.0f} 秒的画面 {digest[:8]}{number}", "scene": "街道"}
        return montage_card.numbered(montage_card.parse(json.dumps(answer, ensure_ascii=False), answer_schema, spans),
                                     list(range(len(frames))))

    def _wait(self, run):
        deadline = time.monotonic() + self.delay
        while time.monotonic() < deadline:
            if run.terminate:
                self.cancelled += 1
                raise Cancelled()
            time.sleep(0.01)

    def release(self):
        self.loaded = False


class AestheticScorer:
    """Validate the bundle at startup and load its CPU runtime on first use."""

    def __init__(self, bundle, manifest_path, threads=None):
        deploy = read_manifest(manifest_path)
        if deploy.get("kind") != "qv-head":
            raise Unavailable(f"unsupported scorer kind in {manifest_path}")
        self._bundle = pathlib.Path(bundle)
        self._process = None
        self._connection = None
        try:
            pin = deploy["bundleManifest"]
            verify_file(self._bundle / "MANIFEST.json", pin)
            versions = {name: importlib.metadata.version(name) for name in ("torch", "transformers")}
            from qv_head.release import load_manifest

            self._manifest = load_manifest(self._bundle)
        except importlib.metadata.PackageNotFoundError as error:
            raise Unavailable(f"the AI runtime has no {error.name}") from error
        except (ImportError, OSError, ValueError, TypeError, KeyError) as error:
            raise Unavailable(f"invalid or unavailable scorer bundle: {error}") from error
        self.memory = deploy["memoryBytes"]
        self.threads = threads or inference_threads()
        self.model = (f"{self._manifest.tag}+manifest-{pin['sha256']}"
                      f"+torch-{versions['torch']}+transformers-{versions['transformers']}")

    def run_options(self):
        return RunHandle()

    def _reply(self, run):
        while not run.terminate:
            if self._connection.poll(0.05):
                return json.loads(self._connection.recv_bytes())
        raise Cancelled()

    def score(self, data, run):
        if not data:
            raise InvalidInput("empty image")
        try:
            if run.terminate:
                raise Cancelled()
            if self._process is None:
                self._connection, child = multiprocessing.Pipe()
                with child:
                    self._process = subprocess.Popen(
                        [sys.executable, "-m", "anas_ai.scoring", str(child.fileno()), str(self._bundle),
                         str(self.threads)], pass_fds=(child.fileno(),))
                self._connection.send_bytes(self._manifest.model_dump_json().encode())
                status, detail = self._reply(run)
                if status != "ready":
                    raise Unavailable(detail)
            self._connection.send_bytes(data)
            status, result = self._reply(run)
            if status == "invalid":
                raise InvalidInput(result)
            return result
        except (Cancelled, Unavailable):
            self.release()
            raise
        except (EOFError, OSError) as error:
            self.release()
            raise Unavailable("scorer process stopped") from error

    def release(self):
        if self._connection is not None:
            self._connection.close()
            self._connection = None
        if self._process is not None:
            # Closing the pipe lets an idle scorer release native resources normally.
            try:
                self._process.wait(timeout=0.3)
            except subprocess.TimeoutExpired:
                self._process.kill()
                self._process.wait()
            self._process = None


class FakeScorer:
    """A deterministic stand-in: equal images get equal scores.

    delay keeps a scoring running for that long, checking whether it was told
    to stop, so that tests can cancel one.
    """

    model = "fake-scorer-sha256"
    memory = 0

    def __init__(self, delay=0.0):
        self.delay = delay
        self.loaded = False
        self.cancelled = 0

    def run_options(self):
        return RunHandle()

    def score(self, data, run):
        if not data:
            raise InvalidInput("empty image")
        self.loaded = True
        deadline = time.monotonic() + self.delay
        while time.monotonic() < deadline:
            if run.terminate:
                self.cancelled += 1
                raise Cancelled()
            time.sleep(0.01)
        digest = hashlib.sha256(data).digest()
        return {"aesthetic": round(1 + 4 * digest[0] / 255, 4), "technical": round(1 + 4 * digest[1] / 255, 4)}

    def release(self):
        self.loaded = False
