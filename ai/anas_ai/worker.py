"""Runs the AI Worker.

    python3 -m anas_ai.worker --model FILE --manifest FILE [--detector FILE --detector-manifest FILE]
        [--face-detector FILE --face-detector-manifest FILE --face-embedder FILE --face-embedder-manifest FILE]
        [--animal-embedder FILE --animal-embedder-manifest FILE]
        [--ocr-server FILE --ocr-runtime-manifest FILE --ocr-model FILE --ocr-model-manifest FILE
         --ocr-mmproj FILE --ocr-mmproj-manifest FILE]
        [--aesthetic-scorer DIR --aesthetic-scorer-manifest FILE]
        [--signals] [--nsfw-classifier FILE --nsfw-classifier-manifest FILE]...
        [--face-landmarker FILE --face-landmarker-manifest FILE] [--socket PATH]
    python3 -m anas_ai.worker --fake [--fake-detector] [--fake-faces] [--fake-animals] [--fake-reader]
        [--fake-scorer] [--fake-signals] [--socket PATH]

Under systemd socket activation the listener arrives as descriptor 3 and
--socket is not needed. The Worker serves one connection at a time and exits
after IDLE_SECONDS without one, or when told to release everything, releasing
the models' memory; systemd starts it again on the next connection.

The image vector model is needed for search, so without it the Worker answers
"unavailable" to everything. The object detector, the face models, the animal
model, the text reader, the aesthetic scorer and the memories' signals only
serve background work:
without one, only its operation is unavailable. The text reader runs
llama-server as a child, which release and the Worker's exit stop.
"""

import argparse
import base64
import contextlib
import logging
import os
import resource
import select
import signal
import socket
import sys
import threading

from anas_ai import describe, memories_title, protocol, providers, signals as memory_signals

IDLE_SECONDS = 600
# The photo service sends thumbnails and a 1600 px detector input; anything
# larger is not what it sends.
MAX_IMAGE_BYTES = 32 << 20
# A key frame for describe_frames is 512 pixels wide.
MAX_KEYFRAME_BYTES = 4 << 20
# The photo service sends queries of at most 200 characters.
MAX_QUERY_CHARS = 1000
SYSTEMD_FIRST_FD = 3
# How often a running detection checks whether the caller hung up.
CANCEL_POLL_SECONDS = 0.05

log = logging.getLogger("anas-ai")


class Detector:
    """A background model (the object detector, the face or animal models, the text reader, the aesthetic
    scorer), or why there is none."""

    def __init__(self, provider=None, reason=None):
        self.provider = provider
        self.reason = reason


def listening_socket(path):
    if os.environ.get("LISTEN_PID") == str(os.getpid()) and os.environ.get("LISTEN_FDS") == "1":
        return socket.socket(fileno=SYSTEMD_FIRST_FD)
    if not path:
        raise SystemExit("--socket is required without systemd socket activation")
    with contextlib.suppress(FileNotFoundError):
        os.unlink(path)
    listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    listener.bind(path)
    listener.listen(8)
    return listener


def started_memory():
    """What this process holds once its models are verified, as the photo service's gate counts it.

    Under systemd that is the memory of the Worker's own cgroup, page cache
    included; elsewhere, its peak resident memory.
    """
    try:
        with open("/proc/self/cgroup", encoding="utf-8") as file:
            path = next(line[3:].strip() for line in file if line.startswith("0::"))
        with open(f"/sys/fs/cgroup{path}/memory.current", encoding="utf-8") as file:
            return int(file.read())
    except (OSError, StopIteration, ValueError):
        return resource.getrusage(resource.RUSAGE_SELF).ru_maxrss << 10


def serve(listener, provider, unavailable_reason=None, idle_seconds=IDLE_SECONDS, detector=None, faces=None,
          animals=None, started=0, reader=None, scorer=None, signals=None):
    """Answers connections until none arrives for idle_seconds or one asks it to release everything.

    started is what the Worker held before serving, which info adds to its models' memory.
    """
    detector = detector or Detector(reason="no object detector")
    faces = faces or Detector(reason="no face models")
    animals = animals or Detector(reason="no animal model")
    reader = reader or Detector(reason="no text reader")
    scorer = scorer or Detector(reason="no aesthetic scorer")
    signals = signals or Detector(reason="no memory signals")
    listener.settimeout(idle_seconds)
    while True:
        try:
            conn, _ = listener.accept()
        except TimeoutError:
            log.info("idle for %d s; exiting", idle_seconds)
            return
        with conn:
            conn.settimeout(None)
            if handle(conn, provider, unavailable_reason, detector, faces, animals, started, reader, scorer, signals):
                log.info("released everything; exiting")
                return


def handle(conn, provider, unavailable_reason, detector, faces=None, animals=None, started=0, reader=None,
           scorer=None, signals=None):
    """Answers one request; returns whether the Worker should exit."""
    try:
        request, fds = protocol.read_request(conn, protocol.MAX_FDS)
    except protocol.TooManyDescriptors as error:
        with contextlib.suppress(OSError):
            protocol.write_response(conn, protocol.failure(protocol.CODE_INVALID_REQUEST, str(error)))
        return False
    except (protocol.ProtocolError, OSError, ValueError) as error:
        log.warning("dropped a malformed request: %s", error)
        return False
    try:
        response = respond(request, fds, provider, unavailable_reason, detector, conn, faces, animals, started, reader,
                           scorer, signals)
    finally:
        for fd in fds:
            os.close(fd)
    if response is None:
        return False
    try:
        protocol.write_response(conn, response)
    except OSError as error:
        log.warning("could not answer: %s", error)
    return request.get("op") == protocol.OP_RELEASE and request.get("what") == "all" and response["ok"]


def respond(request, fds, provider, unavailable_reason, detector, conn=None, faces=None, animals=None, started=0,
            reader=None, scorer=None, signals=None):
    """The response to request, or None when the caller hung up before it was ready."""
    faces = faces or Detector(reason="no face models")
    animals = animals or Detector(reason="no animal model")
    reader = reader or Detector(reason="no text reader")
    scorer = scorer or Detector(reason="no aesthetic scorer")
    signals = signals or Detector(reason="no memory signals")
    if unavailable_reason is not None:
        return protocol.failure(protocol.CODE_UNAVAILABLE, unavailable_reason)
    op = request.get("op")
    if op == protocol.OP_INFO:
        models = (provider, detector.provider, faces.provider, animals.provider, signals.provider)
        memory = started + sum(getattr(model, "memory", 0) for model in models if model is not None)
        fields = {"model": provider.model, "dimensions": provider.dimensions, "memoryBytes": memory}
        if detector.provider is not None:
            fields["detector"] = detector.provider.model
        if faces.provider is not None:
            fields["faceModel"] = faces.provider.model
        if animals.provider is not None:
            fields["animalModel"] = animals.provider.model
        if signals.provider is not None:
            fields["signalsModel"] = signals.provider.model
        if reader.provider is not None:
            # Reading text is a phase of its own, after the other models are
            # released, so its memory is not added to theirs
            # (docs/architecture/photo-ocr.md#资源策略).
            fields["ocrModel"] = reader.provider.model
            fields["ocrMemoryBytes"] = started + reader.provider.memory
        if scorer.provider is not None:
            # Scoring holds a vision tower of its own in PyTorch, about as
            # large as the other models together: a phase of its own too.
            fields["aestheticModel"] = scorer.provider.model
            fields["aestheticMemoryBytes"] = started + scorer.provider.memory
        return protocol.ok(**fields)
    if op == protocol.OP_EMBED_IMAGE:
        if len(fds) != 1:
            return protocol.failure(protocol.CODE_INVALID_INPUT, "embed_image needs exactly one image descriptor")
        return embedded(op, provider, lambda: provider.embed_image(read_limited(fds[0], MAX_IMAGE_BYTES)))
    if op == protocol.OP_EMBED_QUERY:
        text = request.get("text")
        if not isinstance(text, str) or not text.strip() or len(text) > MAX_QUERY_CHARS:
            return protocol.failure(protocol.CODE_INVALID_INPUT, f"embed_query needs text of 1 to {MAX_QUERY_CHARS} characters")
        return embedded(op, provider, lambda: provider.embed_query(text))
    if op == protocol.OP_DETECT_OBJECTS:
        if detector.provider is None:
            return protocol.failure(protocol.CODE_UNAVAILABLE, detector.reason)
        if len(fds) != 1:
            return protocol.failure(protocol.CODE_INVALID_INPUT, "detect_objects needs exactly one image descriptor")
        return detected(detector.provider, fds[0], conn, "boxes")
    if op == protocol.OP_DETECT_FACES:
        if faces.provider is None:
            return protocol.failure(protocol.CODE_UNAVAILABLE, faces.reason)
        if len(fds) != 1:
            return protocol.failure(protocol.CODE_INVALID_INPUT, "detect_faces needs exactly one image descriptor")
        return detected(faces.provider, fds[0], conn, "faces")
    if op == protocol.OP_EMBED_ANIMALS:
        if animals.provider is None:
            return protocol.failure(protocol.CODE_UNAVAILABLE, animals.reason)
        boxes = request.get("boxes")
        if len(fds) != 1 or not valid_boxes(boxes):
            return protocol.failure(protocol.CODE_INVALID_INPUT, "embed_animals needs one image descriptor and "
                                    f"1 to {providers.MAX_ANIMALS} boxes of fractions")
        return detected(Boxed(animals.provider, boxes), fds[0], conn, "vectors")
    if op == protocol.OP_PHOTO_SIGNALS:
        if signals.provider is None:
            return protocol.failure(protocol.CODE_UNAVAILABLE, signals.reason)
        faces_boxes = request.get("faces", [])
        if len(fds) != 1 or not memory_signals.valid_faces(faces_boxes):
            return protocol.failure(protocol.CODE_INVALID_INPUT, "photo_signals needs one image descriptor and at most "
                                    f"{memory_signals.MAX_SIGNAL_FACES} face boxes of fractions")
        return detected(Signalling(signals.provider, faces_boxes), fds[0], conn, "signals")
    if op == protocol.OP_READ_TEXT:
        if reader.provider is None:
            return protocol.failure(protocol.CODE_UNAVAILABLE, reader.reason)
        kind, schema = request.get("kind"), request.get("schema")
        wants_schema = kind == "fields"
        has_schema = isinstance(schema, dict) and bool(schema)
        if len(fds) != 1 or kind not in providers.OCR_KINDS or wants_schema != has_schema or (schema and not wants_schema):
            return protocol.failure(protocol.CODE_INVALID_INPUT, 'read_text needs one image descriptor and "kind": '
                                    '"text", or "fields" with a non-empty "schema" object')
        return detected(Reading(reader.provider, kind, schema), fds[0], conn, "reading")
    if op == protocol.OP_SCORE_AESTHETIC:
        if scorer.provider is None:
            return protocol.failure(protocol.CODE_UNAVAILABLE, scorer.reason)
        if len(fds) != 1:
            return protocol.failure(protocol.CODE_INVALID_INPUT, "score_aesthetic needs exactly one image descriptor")
        return detected(Scoring(scorer.provider), fds[0], conn, "scores")
    if op == protocol.OP_DESCRIBE_FRAMES:
        if reader.provider is None:
            return protocol.failure(protocol.CODE_UNAVAILABLE, reader.reason)
        offsets, groups, duration = request.get("offsets"), request.get("groups"), request.get("duration")
        if not describe.valid_layout(offsets, groups, duration) or len(fds) != len(offsets):
            return protocol.failure(protocol.CODE_INVALID_REQUEST, (
                f"describe_frames needs {describe.FEWEST_FRAMES} to {describe.MOST_FRAMES} image descriptors, "
                '"offsets" rising from 0 for each, "groups" counting beats from 1 in order, and "duration" '
                "not before the last offset"))
        try:
            frames = [read_limited(fd, MAX_KEYFRAME_BYTES) for fd in fds]
        except providers.InvalidInput as error:
            return protocol.failure(protocol.CODE_INVALID_INPUT, str(error))
        found = watched(Describing(reader.provider, offsets, groups, duration), frames, conn, "description")
        if found is not None and found["ok"]:
            found["template"] = describe.TEMPLATE
        return found
    if op == protocol.OP_DESCRIBE_PHOTOS:
        if reader.provider is None:
            return protocol.failure(protocol.CODE_UNAVAILABLE, reader.reason)
        if not memories_title.FEWEST_PHOTOS <= len(fds) <= memories_title.MOST_PHOTOS:
            return protocol.failure(protocol.CODE_INVALID_REQUEST, (
                f"describe_photos needs {memories_title.FEWEST_PHOTOS} to {memories_title.MOST_PHOTOS} image descriptors"))
        try:
            photos = [read_limited(fd, MAX_KEYFRAME_BYTES) for fd in fds]
        except providers.InvalidInput as error:
            return protocol.failure(protocol.CODE_INVALID_INPUT, str(error))
        found = watched(Captioning(reader.provider), photos, conn, "captions")
        if found is not None and found["ok"]:
            found["template"] = memories_title.PHOTO_TEMPLATE
        return found
    if op == protocol.OP_WRITE_TITLE:
        if reader.provider is None:
            return protocol.failure(protocol.CODE_UNAVAILABLE, reader.reason)
        if fds:
            return protocol.failure(protocol.CODE_INVALID_REQUEST, "write_title takes no descriptor")
        try:
            # The request is checked before the model is asked anything.
            memories_title.checked(request)
        except memories_title.InvalidFacts as error:
            return protocol.failure(protocol.CODE_INVALID_REQUEST, f"write_title: {error}")
        found = watched(Titling(reader.provider, request), None, conn, "title")
        if found is not None and found["ok"]:
            found["template"] = memories_title.TITLE_TEMPLATE
        return found
    if op == protocol.OP_RELEASE:
        what = request.get("what")
        if what not in ("detector", "all"):
            return protocol.failure(protocol.CODE_INVALID_INPUT, 'release needs "what": "detector" or "all"')
        for background in (detector, faces, animals, reader, scorer, signals):
            if background.provider is not None:
                background.provider.release()
        return protocol.ok()
    return protocol.failure(protocol.CODE_INTERNAL, f"unknown operation {op!r}")


def embedded(op, provider, embed):
    """Answers with the vector embed returns, or with why it failed."""
    try:
        vector = embed()
    except providers.InvalidInput as error:
        return protocol.failure(protocol.CODE_INVALID_INPUT, str(error))
    except providers.Unavailable as error:
        return protocol.failure(protocol.CODE_UNAVAILABLE, str(error))
    except Exception as error:  # pylint: disable=broad-except
        log.exception("%s failed", op)
        return protocol.failure(protocol.CODE_INTERNAL, type(error).__name__)
    return protocol.ok(
        model=provider.model,
        dimensions=len(vector),
        vector=base64.b64encode(providers.encode_vector(vector)).decode("ascii"),
    )


def valid_boxes(boxes):
    """Whether boxes is 1 to MAX_ANIMALS lists [x0, y0, x1, y1] of ordered fractions."""
    if not isinstance(boxes, list) or not 1 <= len(boxes) <= providers.MAX_ANIMALS:
        return False
    for box in boxes:
        if not isinstance(box, list) or len(box) != 4:
            return False
        if not all(isinstance(value, (int, float)) and not isinstance(value, bool) and 0 <= value <= 1
                   for value in box):
            return False
        if box[0] >= box[2] or box[1] >= box[3]:
            return False
    return True


class Boxed:
    """An animal provider bound to one request's boxes, run the way detections run."""

    def __init__(self, provider, boxes):
        self.provider, self.boxes = provider, boxes
        self.model = provider.model

    def run_options(self):
        return self.provider.run_options()

    def detect(self, data, run):
        return self.provider.embed(data, self.boxes, run)


class Reading:
    """A text reader bound to one request's kind and schema, run the way detections run."""

    def __init__(self, provider, kind, schema):
        self.provider, self.kind, self.schema = provider, kind, schema
        self.model = provider.model

    def run_options(self):
        return self.provider.run_options()

    def detect(self, data, run):
        return self.provider.read(data, self.kind, self.schema, run)


class Scoring:
    """An aesthetic scorer, run the way detections run."""

    def __init__(self, provider):
        self.provider = provider
        self.model = provider.model

    def run_options(self):
        return self.provider.run_options()

    def detect(self, data, run):
        return self.provider.score(data, run)


class Signalling:
    """The memories' signals bound to one request's face boxes, run the way detections run."""

    def __init__(self, provider, faces):
        self.provider, self.faces = provider, faces
        self.model = provider.model

    def run_options(self):
        return self.provider.run_options()

    def detect(self, data, run):
        return self.provider.signals(data, self.faces, run)


class Describing:
    """A text reader bound to one card's layout, describing its key frames the way detections run."""

    def __init__(self, provider, offsets, groups, duration):
        self.provider, self.offsets, self.groups, self.duration = provider, offsets, groups, duration
        self.model = provider.model

    def run_options(self):
        return self.provider.run_options()

    def detect(self, frames, run):
        return self.provider.describe(frames, self.offsets, self.groups, self.duration, run)


class Captioning:
    """A text reader writing the memories' captions of key photos, the way detections run."""

    def __init__(self, provider):
        self.provider = provider
        self.model = provider.model

    def run_options(self):
        return self.provider.run_options()

    def detect(self, photos, run):
        return [memories_title.caption(self.provider, data, run) for data in photos]


class Titling:
    """A text reader writing one memory's title from a request's facts, the way detections run."""

    def __init__(self, provider, request):
        self.provider, self.request = provider, request
        self.model = provider.model

    def run_options(self):
        return self.provider.run_options()

    def detect(self, _data, run):
        return memories_title.write_title(self.provider, self.request, run)


def detected(detector, fd, conn, key):
    """Answers with what detector finds in the image under key ("boxes",
    "faces" or "vectors"), or None when the caller hung up."""
    try:
        data = read_limited(fd, MAX_IMAGE_BYTES)
    except providers.InvalidInput as error:
        return protocol.failure(protocol.CODE_INVALID_INPUT, str(error))
    return watched(detector, data, conn, key)


def watched(detector, data, conn, key):
    """Answers with what detector makes of data under key, or None when the caller hung up.

    The work runs on its own thread while this one watches the connection:
    when the photo service hangs up because the user became active, the work
    is told to stop and the Worker is free at once.
    """
    run = detector.run_options()
    outcome = {}

    def work():
        try:
            outcome["found"] = detector.detect(data, run)
        except BaseException as error:  # noqa: BLE001  handed to the waiting thread, which reports it
            outcome["error"] = error

    thread = threading.Thread(target=work, name="detect", daemon=True)
    thread.start()
    while thread.is_alive():
        thread.join(CANCEL_POLL_SECONDS)
        if thread.is_alive() and conn is not None and not run.terminate and hung_up(conn):
            run.terminate = True
    error = outcome.pop("error", None)
    if error is not None:
        # Its traceback holds the detection's frames through outcome, a cycle
        # that would keep the image and session alive until the cyclic
        # collector runs.
        error.__traceback__ = None
    if isinstance(error, providers.Cancelled) or run.terminate:
        log.info("detection cancelled")
        return None
    if isinstance(error, providers.InvalidInput):
        return protocol.failure(protocol.CODE_INVALID_INPUT, str(error))
    if isinstance(error, providers.Unavailable):
        return protocol.failure(protocol.CODE_UNAVAILABLE, str(error))
    if isinstance(error, providers.InvalidResult):
        return protocol.failure(protocol.CODE_INVALID_RESULT, str(error))
    if error is not None:
        log.error("detecting %s failed: %r", key, error)
        return protocol.failure(protocol.CODE_INTERNAL, type(error).__name__)
    return protocol.ok(model=detector.model, **{key: outcome["found"]})


def hung_up(conn):
    """Whether the peer has closed the connection."""
    readable, _, _ = select.select([conn], [], [], 0)
    if not readable:
        return False
    try:
        return conn.recv(1, socket.MSG_PEEK | socket.MSG_DONTWAIT) == b""
    except BlockingIOError:
        return False
    except OSError:
        return True


def read_limited(fd, limit):
    chunks, size = [], 0
    while True:
        chunk = os.read(fd, 1 << 20)
        if not chunk:
            return b"".join(chunks)
        size += len(chunk)
        if size > limit:
            raise providers.InvalidInput(f"image larger than {limit} bytes")
        chunks.append(chunk)


def load_signals(args):
    """The memories' signals with the classifiers and landmarker given; one that
    cannot load is left out and logged, the pixel signals stay."""
    if len(args.nsfw_classifier) != len(args.nsfw_classifier_manifest):
        raise SystemExit("give each --nsfw-classifier its --nsfw-classifier-manifest")
    try:
        import numpy  # noqa: F401
        import PIL  # noqa: F401
    except ImportError as error:
        log.error("memory signals unavailable: %s", error)
        return Detector(reason=f"the AI runtime cannot load {error.name}")
    classifiers = []
    for path, manifest in zip(args.nsfw_classifier, args.nsfw_classifier_manifest, strict=True):
        try:
            classifiers.append(memory_signals.NsfwClassifier(path, manifest, args.threads))
        except providers.Unavailable as error:
            log.error("nudity classifier %s unavailable: %s", path, error)
    landmarker = None
    if args.face_landmarker and args.face_landmarker_manifest:
        try:
            landmarker = memory_signals.BlinkLandmarker(args.face_landmarker, args.face_landmarker_manifest)
        except providers.Unavailable as error:
            log.error("face landmarker unavailable: %s", error)
    return Detector(memory_signals.SignalsProvider(classifiers, landmarker))


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--socket", help="listen here when not socket-activated")
    parser.add_argument("--model", help="the .litertlm model file")
    parser.add_argument("--manifest", help="the model manifest that pins its size and SHA-256")
    parser.add_argument("--vision-tokens", type=int, default=70, choices=providers.VISION_TOKENS)
    parser.add_argument("--cache-dir", help="a writable directory for the runtime's weight cache")
    parser.add_argument("--detector", help="the object detector's .onnx file")
    parser.add_argument("--detector-manifest", help="the detector manifest that pins its size and SHA-256")
    parser.add_argument("--face-detector", help="the face detector's .onnx file")
    parser.add_argument("--face-detector-manifest", help="the face detector's manifest")
    parser.add_argument("--face-embedder", help="the face recognition model's .onnx file")
    parser.add_argument("--face-embedder-manifest", help="the face recognition model's manifest")
    parser.add_argument("--animal-embedder", help="the animal identity model's .onnx file")
    parser.add_argument("--animal-embedder-manifest", help="the animal identity model's manifest")
    parser.add_argument("--ocr-server", help="llama-server, which reads the text in photos")
    parser.add_argument("--ocr-runtime-manifest", help="the llama.cpp manifest that names its version")
    parser.add_argument("--ocr-model", help="the text reader's language model, a .gguf file")
    parser.add_argument("--ocr-model-manifest", help="its manifest")
    parser.add_argument("--ocr-mmproj", help="the text reader's vision encoder, a .gguf file")
    parser.add_argument("--ocr-mmproj-manifest", help="its manifest")
    parser.add_argument("--aesthetic-scorer", help="the aesthetic scorer's bundle, a directory with its MANIFEST.json")
    parser.add_argument("--aesthetic-scorer-manifest", help="the manifest that pins the bundle's MANIFEST.json")
    parser.add_argument("--signals", action="store_true", help="compute the memories' signals (NumPy and Pillow)")
    parser.add_argument("--nsfw-classifier", action="append", default=[], help="a nudity classifier's .onnx file")
    parser.add_argument("--nsfw-classifier-manifest", action="append", default=[], help="its manifest, in order")
    parser.add_argument("--face-landmarker", help="MediaPipe's face_landmarker.task, for eye blinks")
    parser.add_argument("--face-landmarker-manifest", help="its manifest")
    parser.add_argument("--threads", type=int, help="detector threads (default: the cores less the reserve)")
    parser.add_argument("--fake", action="store_true", help="serve deterministic fake vectors")
    parser.add_argument("--fake-detector", action="store_true", help="serve deterministic fake boxes")
    parser.add_argument("--fake-faces", action="store_true", help="serve deterministic fake faces")
    parser.add_argument("--fake-animals", action="store_true", help="serve deterministic fake animal vectors")
    parser.add_argument("--fake-reader", action="store_true", help="serve deterministic fake readings")
    parser.add_argument("--fake-scorer", action="store_true", help="serve deterministic fake aesthetic scores")
    parser.add_argument("--fake-signals", action="store_true", help="serve deterministic fake memory signals")
    parser.add_argument("--idle-seconds", type=int, default=IDLE_SECONDS)
    args = parser.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s", stream=sys.stderr)

    provider, reason = None, None
    if args.fake:
        provider = providers.FakeProvider()
    elif args.model and args.manifest:
        try:
            provider = providers.MediaPipeProvider(args.model, args.manifest, args.vision_tokens, args.cache_dir)
        except providers.Unavailable as error:
            # Answer "unavailable" instead of exiting, so socket activation
            # does not restart a Worker that cannot load its model.
            reason = str(error)
            log.error("model unavailable: %s", reason)
    else:
        parser.error("give --fake, or --model and --manifest")
    detector = Detector(reason="no object detector")
    if args.fake_detector:
        detector = Detector(providers.FakeDetector())
    elif args.detector and args.detector_manifest:
        try:
            detector = Detector(providers.OnnxDetector(args.detector, args.detector_manifest, args.threads))
        except providers.Unavailable as error:
            detector = Detector(reason=str(error))
            log.error("object detector unavailable: %s", error)
    faces = Detector(reason="no face models")
    if args.fake_faces:
        faces = Detector(providers.FakeFaces())
    elif args.face_detector and args.face_detector_manifest and args.face_embedder and args.face_embedder_manifest:
        try:
            faces = Detector(providers.FaceProvider(args.face_detector, args.face_detector_manifest,
                                                    args.face_embedder, args.face_embedder_manifest, args.threads))
        except providers.Unavailable as error:
            faces = Detector(reason=str(error))
            log.error("face models unavailable: %s", error)
    animals = Detector(reason="no animal model")
    if args.fake_animals:
        animals = Detector(providers.FakeAnimals())
    elif args.animal_embedder and args.animal_embedder_manifest:
        try:
            animals = Detector(providers.AnimalProvider(args.animal_embedder, args.animal_embedder_manifest,
                                                        args.threads))
        except providers.Unavailable as error:
            animals = Detector(reason=str(error))
            log.error("animal model unavailable: %s", error)
    reader = Detector(reason="no text reader")
    ocr = (args.ocr_server, args.ocr_runtime_manifest, args.ocr_model, args.ocr_model_manifest, args.ocr_mmproj,
           args.ocr_mmproj_manifest)
    if args.fake_reader:
        reader = Detector(providers.FakeReader())
    elif all(ocr):
        try:
            reader = Detector(providers.LlamaReader([args.ocr_server], args.ocr_model, args.ocr_model_manifest,
                                                    args.ocr_mmproj, args.ocr_mmproj_manifest,
                                                    args.ocr_runtime_manifest, args.threads, args.cache_dir))
        except providers.Unavailable as error:
            reader = Detector(reason=str(error))
            log.error("text reader unavailable: %s", error)
    scorer = Detector(reason="no aesthetic scorer")
    if args.fake_scorer:
        scorer = Detector(providers.FakeScorer())
    elif args.aesthetic_scorer and args.aesthetic_scorer_manifest and os.path.exists(args.aesthetic_scorer):
        try:
            scorer = Detector(providers.AestheticScorer(args.aesthetic_scorer, args.aesthetic_scorer_manifest,
                                                        args.threads))
        except providers.Unavailable as error:
            scorer = Detector(reason=str(error))
            log.error("aesthetic scorer unavailable: %s", error)
    signals = Detector(reason="no memory signals")
    if args.fake_signals:
        signals = Detector(memory_signals.FakeSignals())
    elif args.signals:
        signals = load_signals(args)
    if provider is not None:
        log.info("serving %s (%d dimensions)", provider.model, provider.dimensions)
    if detector.provider is not None:
        log.info("detecting with %s (%s threads)", detector.provider.model, getattr(detector.provider, "threads", "-"))
    if faces.provider is not None:
        log.info("finding faces with %s", faces.provider.model)
    if animals.provider is not None:
        log.info("telling pets apart with %s", animals.provider.model)
    if reader.provider is not None:
        log.info("reading text with %s", reader.provider.model)
    if scorer.provider is not None:
        log.info("scoring photos with %s", scorer.provider.model)
    if signals.provider is not None:
        log.info("computing memory signals with %s", signals.provider.model)
    started = started_memory()
    log.info("started with %d MiB", started >> 20)
    # systemd stops the Worker with SIGTERM, and so may whatever else runs it;
    # exiting through the finally below stops llama-server too, which would
    # otherwise outlive the Worker outside systemd (it held 3 GiB on the NAS).
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    with listening_socket(args.socket) as listener:
        try:
            serve(listener, provider, reason, args.idle_seconds, detector, faces, animals, started, reader, scorer,
                  signals)
        except SystemExit:
            pass
        finally:
            for background in (reader, scorer):
                if background.provider is not None:
                    background.provider.release()
    # Hand the memory back at once. Tearing the models down object by object
    # took 40 seconds under memory pressure on the local stack, and until the
    # process ends systemd cannot start the Worker the next search needs.
    logging.shutdown()
    os._exit(0)


if __name__ == "__main__":
    main()
