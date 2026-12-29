"""What the AI Worker answers to the photo service, with the fake providers (standard library only)."""

import base64
import contextlib
import gc
import hashlib
import importlib.metadata
import importlib.util
import json
import os
import socket
import struct
import subprocess
import sys
import tempfile
import time
import unittest
import weakref
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from anas_ai import protocol, providers, worker


def send(conn, request, *images):
    """Sends a request the way internal/aiworker does; images are the bytes of each file sent along, or a descriptor."""
    with contextlib.ExitStack() as files:
        fds = []
        for image in images:
            if isinstance(image, bytes):
                file = files.enter_context(tempfile.TemporaryFile())
                file.write(image)
                file.seek(0)
                image = file.fileno()
            fds.append(image)
        payload = json.dumps(request).encode()
        socket.send_fds(conn, [struct.pack(">I", len(payload)) + payload], fds)


def answer(conn):
    """The response on conn, read until the Worker has closed its end: only then has it let go of the request."""
    with conn.makefile("rb") as reply:
        (length,) = struct.unpack(">I", reply.read(4))
        body = reply.read(length)
        if reply.read(1):
            raise ValueError("the Worker sent data after the response")
    return json.loads(body)


def call(path, request, *images):
    """What the Worker listening at path answers to request."""
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
        conn.settimeout(30)
        conn.connect(path)
        send(conn, request, *images)
        return answer(conn)


def pinned(directory, name, content=b"weights", /, **fields):
    """Writes a model file and the manifest that pins it, with fields changed; returns the path of each."""
    model, manifest = Path(directory, name), Path(directory, name + ".json")
    model.write_bytes(content)
    manifest.write_text(json.dumps({"name": name, "sizeBytes": len(content), "memoryBytes": 1 << 20,
                                    "sha256": hashlib.sha256(content).hexdigest(), **fields}), encoding="utf-8")
    return str(model), str(manifest)


PHOTO = b"photo 2"
BOXES = [[0.1, 0.2, 0.5, 0.9], [0.5, 0, 1, 0.5]]
READ = {"op": "read_text", "kind": "text"}
CARD = {"op": "describe_frames", "offsets": [0, 2, 4], "groups": [1, 2, 3], "duration": 6}
# Each background operation: its request, the part of the Worker that serves
# it, how many images it takes, and what the fake makes of PHOTO.
BACKGROUND = (
    # As HashBoxes in internal/aiworker/aiworkertest.
    ({"op": "detect_objects"}, "detector", providers.FakeDetector, 1, {"boxes": [
        [159, 0.9835, 0.002, 0.349, 0.502, 0.849], [201, 0.9451, 0.1039, 0.3412, 0.6039, 0.8412],
        [116, 0.8655, 0.0902, 0.1804, 0.5902, 0.6804]]}),
    ({"op": "detect_faces"}, "faces", providers.FakeFaces, 1, {"faces": providers.FakeFaces().detect(PHOTO, None)}),
    ({"op": "embed_animals", "boxes": BOXES}, "animals", providers.FakeAnimals, 1,
     {"vectors": providers.FakeAnimals().embed(PHOTO, BOXES, None)}),
    (READ, "reader", providers.FakeReader, 1,
     {"reading": {"text": "fake text 9b73ce2e", "logprobs": [["fake text 9b73ce2e", 0.0]], "finish": "stop"}}),
    (CARD, "reader", providers.FakeReader, 3, {"template": "montage-card/v1", "description": {
        "camera": "地面", "process": ["走过"], "summary": "一段 6 秒的画面 1c3e677b", "scene": "街道",
        "beats": [{"shot_size": "远景", "what": "画面 1 1c3e67", "frames": [1, 1]},
                  {"shot_size": "全景", "what": "画面 2 1c3e67", "frames": [2, 2]},
                  {"shot_size": "中景", "what": "画面 3 1c3e67", "frames": [3, 3]}]}}),
    ({"op": "score_aesthetic"}, "scorer", providers.FakeScorer, 1,
     {"scores": {"aesthetic": 3.4314, "technical": 2.8039}}),
)


class WorkerTest(unittest.TestCase):
    def setUp(self):
        self.provider = providers.FakeProvider(dimensions=8)
        self.enterContext(mock.patch.object(worker.log, "disabled", True))

    def handle(self, conn, reason=None, started=0, **models):
        """Serves the request on conn with models, each a provider or why there is none."""
        models = {role: worker.Detector(reason=model) if isinstance(model, str) else worker.Detector(model)
                  for role, model in {"detector": "no object detector", **models}.items()}
        return worker.handle(conn, self.provider, reason, started=started, **models)

    def ask(self, request, *images, **state):
        client, server = socket.socketpair()
        with client:
            client.settimeout(30)
            with server:
                send(client, request, *images)
                self.exits = self.handle(server, **state)
            return answer(client)

    def abandon(self, request, *images, running, **models):
        """Serves a request whose caller hangs up before its turn or, when running, as the work starts."""
        client, server = socket.socketpair()
        with client, server:
            send(client, request, *images)
            for model in models.values():
                options = model.run_options
                model.run_options = lambda options=options: client.close() or options()
            if not running:
                client.close()
            self.assertFalse(self.handle(server, **models))

    def test_info_names_each_model_and_what_it_holds(self):
        self.assertEqual(self.ask({"op": "info"}, started=5),
                         {"ok": True, "model": "fake-sha256-8", "dimensions": 8, "memoryBytes": 5})
        models = {"detector": providers.FakeDetector(), "faces": providers.FakeFaces(),
                  "animals": providers.FakeAnimals(), "reader": providers.FakeReader(),
                  "scorer": providers.FakeScorer()}
        for memory, model in zip((10, 20, 40, 80, 160, 320), (self.provider, *models.values()), strict=True):
            model.memory = memory
        # Reading and scoring are phases of their own: their memory is not added to the other models'.
        self.assertEqual(self.ask({"op": "info"}, started=5, **models), {
            "ok": True, "model": "fake-sha256-8", "dimensions": 8, "memoryBytes": 5 + 10 + 20 + 40 + 80,
            "detector": "fake-detector-sha256", "faceModel": "fake-faces-sha256", "animalModel": "fake-animals-sha256",
            "ocrModel": "fake-reader-sha256", "ocrMemoryBytes": 5 + 160,
            "aestheticModel": "fake-scorer-sha256", "aestheticMemoryBytes": 5 + 320})

    def test_embeds_images_and_queries(self):
        self.provider = mock.Mock(model="gemma", dimensions=2)
        embedded = {"ok": True, "model": "gemma", "dimensions": 2, "vector": "AACAPwAAAMA="}  # 1 and -2 in float32
        for op, embed, value in (("embed_image", self.provider.embed_image, PHOTO),
                                 ("embed_query", self.provider.embed_query, "猫" * worker.MAX_QUERY_CHARS)):
            request, images = ({"op": op}, [value]) if op == "embed_image" else ({"op": op, "text": value}, [])
            with self.subTest(op):
                embed.return_value = [1.0, -2.0]
                self.assertEqual(self.ask(request, *images), embedded)
                embed.assert_called_once_with(value)
                for error, code, message in (
                        (providers.InvalidInput("not an image"), "invalid_input", "not an image"),
                        (providers.Unavailable("no memory"), "unavailable", "no memory"),
                        (MemoryError(), "internal", "MemoryError")):
                    embed.side_effect = error
                    self.assertEqual(self.ask(request, *images)["error"], {"code": code, "message": message})

    def test_refuses_what_it_cannot_embed(self):
        self.provider = mock.Mock(model="gemma", dimensions=2)
        for request, images, code in (
                ({"op": "embed_image"}, [], "invalid_input"), ({"op": "embed_image"}, [PHOTO, PHOTO], "invalid_input"),
                ({"op": "embed_query"}, [], "invalid_input"), ({"op": "embed_query", "text": 7}, [], "invalid_input"),
                ({"op": "embed_query", "text": "  "}, [], "invalid_input"),
                ({"op": "embed_query", "text": "猫" * (worker.MAX_QUERY_CHARS + 1)}, [], "invalid_input"),
                ({"op": "embed_text", "text": "猫"}, [], "internal")):
            with self.subTest(request, images=len(images)):
                self.assertEqual(self.ask(request, *images)["error"]["code"], code)
        self.assertEqual(self.provider.mock_calls, [])
        for request, images in (({"op": "info"}, []), ({"op": "embed_image"}, [PHOTO]),
                                ({"op": "embed_query", "text": "猫"}, []), ({"op": "detect_objects"}, [PHOTO])):
            self.assertEqual(self.ask(request, *images, reason="model file missing")["error"],
                             {"code": "unavailable", "message": "model file missing"}, request)

    def test_a_background_operation_answers_until_its_model_is_released(self):
        for request, role, fake, count, found in BACKGROUND:
            with self.subTest(request["op"]):
                model = fake()
                for _ in range(2):
                    self.assertEqual(self.ask(request, *[PHOTO] * count, **{role: model}),
                                     {"ok": True, "model": model.model, **found})
                self.assertEqual(self.ask({"op": "release"}, **{role: model})["error"]["code"], "invalid_input")
                self.assertTrue(model.loaded)
                for what, exits in (("detector", False), ("all", True)):
                    self.ask(request, *[PHOTO] * count, **{role: model})
                    self.assertEqual(self.ask({"op": "release", "what": what}, **{role: model}), {"ok": True})
                    self.assertEqual((model.loaded, self.exits), (False, exits))

    def test_a_background_operation_refuses_what_it_cannot_serve(self):
        # A directory opens, but reading it fails, as a failing disk does.
        directory = os.open(tempfile.gettempdir(), os.O_RDONLY)
        self.addCleanup(os.close, directory)
        for request, role, fake, count, _ in BACKGROUND:
            with self.subTest(request["op"]):
                model, photos = fake(), [PHOTO] * count
                malformed = "invalid_request" if request is CARD else "invalid_input"
                self.assertEqual(self.ask(request, *photos, **{role: "not installed"})["error"],
                                 {"code": "unavailable", "message": "not installed"})
                for images, code in (([], malformed), ([*photos, PHOTO], malformed),
                                     ([*photos[1:], b""], "invalid_input")):
                    self.assertEqual(self.ask(request, *images, **{role: model})["error"]["code"], code, images)
                self.assertEqual(self.ask(request, *photos[1:], directory, **{role: model})["error"],
                                 {"code": "internal", "message": "IsADirectoryError"})
                self.assertFalse(model.loaded)

    def test_an_image_past_the_limit_is_refused(self):
        for request, count, limit in (
                ({"op": "embed_image"}, 1, "MAX_IMAGE_BYTES"), ({"op": "detect_objects"}, 1, "MAX_IMAGE_BYTES"),
                (CARD, 3, "MAX_KEYFRAME_BYTES")):
            models = {"detector": providers.FakeDetector(), "reader": providers.FakeReader()}
            with self.subTest(request["op"]), mock.patch.object(worker, limit, len(PHOTO)):
                self.assertTrue(self.ask(request, *[PHOTO] * count, **models)["ok"])
                self.assertEqual(self.ask(request, *[PHOTO + b"!"] * count, **models)["error"],
                                 {"code": "invalid_input", "message": "image larger than 7 bytes"})

    def test_the_fields_of_a_background_request_are_checked(self):
        square = [0, 0, 1, 1]
        for request, model, changes in (
                (BACKGROUND[2][0], {"animals": providers.FakeAnimals()}, [{"boxes": boxes} for boxes in (
                    None, [], [square] * (providers.MAX_ANIMALS + 1), [[0, 0, 1]], [[0.5, 0, 0.5, 1]],
                    [[0, 0.5, 1, 0.5]], [[0, 0, 1, 1.5]], [[-0.1, 0, 1, 1]], [[0, 0, True, 1]], ["0011"])]),
                (READ, {"reader": providers.FakeReader()}, [
                    {"kind": None}, {"kind": "summary"}, {"kind": "text", "schema": {"金额": ""}}, {"kind": "fields"},
                    {"kind": "fields", "schema": {}}, {"kind": "fields", "schema": ["金额"]}])):
            for change in changes:
                with self.subTest(change):
                    self.assertEqual(self.ask({**request, **change}, PHOTO, **model)["error"]["code"], "invalid_input")
        reply = self.ask({"op": "embed_animals", "boxes": [square] * providers.MAX_ANIMALS}, PHOTO,
                         animals=providers.FakeAnimals())
        self.assertEqual(len(reply["vectors"]), providers.MAX_ANIMALS)
        reply = self.ask({"op": "read_text", "kind": "fields", "schema": {"金额": "", "明细": [{"名称": ""}]}}, PHOTO,
                         reader=providers.FakeReader())
        self.assertEqual(json.loads(reply["reading"]["text"]), {"金额": "金额-9b73ce", "明细": [{"名称": "名称-9b73ce"}]})

    def test_a_card_is_described_or_refused_whole(self):
        def card(count, frame=PHOTO, **change):
            layout = {"offsets": list(range(count)), "groups": list(range(1, count + 1)), "duration": count, **change}
            return self.ask({"op": "describe_frames", **layout}, *[frame] * count, reader=providers.FakeReader())

        self.assertEqual(len(card(20)["description"]["beats"]), 20)
        for reply, code in ((card(21), "invalid_request"),  # the kernel drops the descriptors past 20
                            (card(3, groups=[1, 3, 3]), "invalid_request"),
                            (card(3, providers.FAKE_REFUSE), "invalid_input"),
                            (card(3, providers.FAKE_INVALID), "invalid_result")):
            self.assertEqual(reply["error"]["code"], code, reply)

    def test_a_failure_is_told_by_its_code(self):
        # invalid_input and invalid_result are final, unavailable waits, internal spends one attempt.
        for error, code, message in (
                (providers.InvalidInput("not an image"), "invalid_input", "not an image"),
                (providers.Unavailable("no server"), "unavailable", "no server"),
                (providers.InvalidResult("not JSON"), "invalid_result", "not JSON"),
                (providers.Failed("503"), "internal", "Failed"), (OSError(), "internal", "OSError"),
                (SystemExit(), "internal", "SystemExit")):
            with self.subTest(error):
                model = providers.FakeDetector()
                model.detect = mock.Mock(side_effect=error)
                self.assertEqual(self.ask({"op": "detect_objects"}, PHOTO, detector=model)["error"],
                                 {"code": code, "message": message})
        # A runtime that is installed but does not load.
        for error in (ImportError, OSError):
            model.run_options = mock.Mock(side_effect=error)
            self.assertEqual(self.ask({"op": "detect_objects"}, PHOTO, detector=model)["error"], {
                "code": "unavailable", "message": f"cannot start fake-detector-sha256: {error.__name__}"})

    def test_a_caller_that_hangs_up_frees_the_worker(self):
        for request, role, fake, count, _ in BACKGROUND:
            with self.subTest(request["op"]):
                model = fake()
                self.abandon(request, *[PHOTO] * count, running=False, **{role: model})
                self.assertFalse(model.loaded)
                if hasattr(model, "delay"):
                    model.delay = 30
                    self.abandon(request, *[PHOTO] * count, running=True, **{role: model})
                    self.assertEqual(model.cancelled, 1)
        # A search is not stopped; its answer has nowhere to go.
        self.abandon({"op": "embed_query", "text": "猫"}, running=False)

    def test_a_cancelled_detection_lets_go_of_what_it_held(self):
        # Without the cyclic collector: the stored error's traceback must not
        # keep the detection's frame, and the session in it, alive.
        gc.disable()
        self.addCleanup(gc.enable)
        sessions = []

        def detect(_data, run):
            session = set()
            sessions.append(weakref.ref(session))
            while not run.terminate:
                time.sleep(0.01)
            raise providers.Cancelled()

        model = providers.FakeDetector()
        model.detect = detect
        self.abandon({"op": "detect_objects"}, PHOTO, running=True, detector=model)
        self.assertEqual([session() for session in sessions], [None])

    def test_a_malformed_request_is_dropped(self):
        for frame in (b"", struct.pack(">I", 1) + b"{", struct.pack(">I", protocol.MAX_FRAME + 1)):
            client, server = socket.socketpair()
            with self.subTest(frame), client:
                client.settimeout(30)
                with server:
                    client.sendall(frame)
                    client.shutdown(socket.SHUT_WR)
                    self.assertFalse(self.handle(server))
                self.assertEqual(client.recv(1), b"")

    def test_leaves_when_idle_and_without_its_model_although_it_is_asked(self):
        # The photo service asks every minute: counted anew each time, a Worker
        # that could not read its model would never leave and read it again.
        for reason, clock, waits in ((None, [], [600, 600]), ("model unreadable", [0, 0, 599], [600, 1]),
                                     ("model unreadable", [0, 0, 600], [600])):
            with (self.subTest(reason, clock=clock), mock.patch.object(worker, "time") as time_,
                  mock.patch.object(worker, "handle", return_value=False)):
                time_.monotonic.side_effect = clock
                listener = mock.Mock()
                listener.accept.side_effect = [(mock.MagicMock(), None), TimeoutError()]
                worker.serve(listener, None, reason)
                self.assertEqual([wait.args[0] for wait in listener.settimeout.call_args_list], waits)

    def test_the_fakes_meet_the_same_person_and_pet_again(self):
        photos = [b"photo %d" % i for i in range(12)]
        faces = [face["vector"] for photo in photos for face in providers.FakeFaces().detect(photo, None)]
        pets = [vector for photo in photos for vector in providers.FakeAnimals().embed(photo, BOXES, None)]
        for name, encoded in (("faces", faces), ("pets", pets)):
            with self.subTest(name):
                vectors = [[value for value, in struct.iter_unpack("<f", base64.b64decode(text))] for text in encoded]
                alike = [sum(x * y for x, y in zip(a, b, strict=True)) for a in vectors for b in vectors if a is not b]
                self.assertTrue(all(abs(sum(value * value for value in vector) - 1) < 1e-4 for vector in vectors))
                self.assertGreater(max(alike), 0.99)
                self.assertLess(min(alike), 0.5)

    def test_leaves_cores_for_the_user(self):
        for cores, threads in ((8, 6), (2, 1), (1, 1)):
            with mock.patch.object(os, "sched_getaffinity", return_value=set(range(cores))):
                self.assertEqual(providers.inference_threads(), threads)


class ManifestTest(unittest.TestCase):
    def test_only_the_pinned_file_passes(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        model, manifest = pinned(directory, "model")
        self.assertEqual(providers.verify_model(model, manifest), {
            "name": "model", "sizeBytes": 7, "memoryBytes": 1 << 20, "sha256": hashlib.sha256(b"weights").hexdigest()})
        with self.assertRaises(providers.Cancelled):  # hashing gigabytes takes seconds
            providers.verify_file(model, json.loads(Path(manifest).read_text()), stopped=lambda: True)
        with self.assertRaises(providers.Unavailable):
            providers.verify_model(model + ".absent", manifest)
        # The gate weighs memoryBytes before the model is loaded, so a manifest must give it.
        for change in ({"memoryBytes": None}, {"memoryBytes": -1}, {"memoryBytes": True}, {"memoryBytes": "1 MiB"},
                       {"sizeBytes": None}, {"sizeBytes": 8}, {"sha256": None},
                       {"sha256": hashlib.sha256(b"Weights").hexdigest()}):
            with self.subTest(change), self.assertRaises(providers.Unavailable):
                providers.verify_model(*pinned(directory, "changed", **change))
        for content in ("[]", "{", None):
            Path(manifest).unlink() if content is None else Path(manifest).write_text(content)
            with self.subTest(content), self.assertRaises(providers.Unavailable):
                providers.verify_model(model, manifest)


# The scorer's child process, with the real anas_ai.scoring around a stand-in for PyTorch and the scorer itself.
SCORER = """
import json, sys, time
from multiprocessing.connection import Connection
from types import SimpleNamespace as Module

class ScorerError(Exception):
    pass

class Scorer:
    def __init__(self, bundle, manifest, device):
        if sys.argv[4] == "slow":
            time.sleep(30)
        if sys.argv[4] == "broken":
            raise OSError("weights do not match")

    def score_bytes(self, image):
        if image == b"text":
            raise ScorerError("not an image")
        if image == b"crash":
            sys.exit(1)
        return Module(aesthetic=2.50001, technical=3.5)

sys.modules["torch"] = Module(set_num_threads=lambda threads: None)
sys.modules["qv_head.release"] = Module(ReleaseManifest=Module(model_validate_json=json.loads))
sys.modules["qv_head.scorer"] = Module(Scorer=Scorer, ScorerError=ScorerError)
from anas_ai import scoring
with Connection(int(sys.argv[1])) as channel:
    scoring.serve(channel, sys.argv[2], int(sys.argv[3]))
"""


class ScorerBundleTest(unittest.TestCase):
    """The aesthetic scorer: what it checks when the Worker starts, and the child process that scores."""

    def bundle(self, release=None, kind="qv-head", **pin):
        """A bundle directory holding only its MANIFEST.json, and the deploy manifest that pins it."""
        directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        content = json.dumps(release).encode()
        (directory / "MANIFEST.json").write_bytes(content)
        self.sha256 = hashlib.sha256(content).hexdigest()
        (directory / "deploy.json").write_text(json.dumps({
            "name": "test-scorer", "kind": kind, "memoryBytes": 2 << 30,
            "bundleManifest": {"sizeBytes": len(content), "sha256": self.sha256, **pin}}))
        return directory, directory / "deploy.json"

    def test_only_the_pinned_bundle_and_kind_pass_the_check(self):
        missing = importlib.metadata.PackageNotFoundError("torch")
        with mock.patch("importlib.metadata.version", side_effect=missing):
            for change, reason in (({"kind": "onnx"}, "kind"), ({"sha256": "0" * 64}, "SHA-256"), ({}, "no torch")):
                with self.subTest(reason), self.assertRaisesRegex(providers.Unavailable, reason):
                    providers.AestheticScorer(*self.bundle(**change), threads=1)

    @unittest.skipUnless(importlib.util.find_spec("pydantic"), "requires the scorer schema dependency")
    @mock.patch("importlib.metadata.version", return_value="test")
    def test_the_bundles_own_manifest_is_validated(self, _version):
        dimensions = ["aesthetic", "technical"]
        release = {
            "name": "test-scorer", "version": "1.0.0", "dimensions": dimensions, "schema_version": "1.0",
            "tower_sha256": "a" * 64, "head_sha256": "b" * 64, "created_at": "2026-01-01T00:00:00Z",
            "tower": {"taps": [5], "min_pixels": 65536, "max_pixels": 1048576, "precision": "bf16"},
            "base_model": {"model_id": "model", "license": "test", "revision": "0" * 40},
            "score_min": 1, "score_max": 5, "train_run_id": "train", "best_epoch": 1,
            "eval": {"dataset": "eva", "run_id": "eval", "n_items": 1, "ids_fingerprint": "a" * 64,
                     "metrics": {name: {"srcc": 1, "plcc": 1, "mae_1_5": 0} for name in dimensions},
                     "device": "cpu", "latency_p50_ms": 1},
            "git_commit": "1" * 40, "git_dirty": False,
            "files": [{"path": path, "sha256": "a" * 64, "size_bytes": 1} for path in
                      ("model/head.pt", "model/tower/config.json", "model/tower/model.safetensors",
                       "model/tower/preprocessor_config.json")]}
        scorer = providers.AestheticScorer(*self.bundle(release), threads=1)
        # The digest covers the tower, the head and the preprocessing.
        self.assertEqual(scorer.model, f"test-scorer@1.0.0+manifest-{self.sha256}+torch-test+transformers-test")
        del release["tower"]
        with self.assertRaises(providers.Unavailable):
            providers.AestheticScorer(*self.bundle(release), threads=1)

    def test_scores_in_a_child_that_a_failure_replaces(self):
        loaded = SimpleNamespace(tag="scorer@1", model_dump_json=lambda: "{}")
        release = SimpleNamespace(load_manifest=lambda _bundle: loaded)
        with (mock.patch.dict(sys.modules, {"qv_head.release": release}),
              mock.patch("importlib.metadata.version", return_value="1")):
            scorer = providers.AestheticScorer(*self.bundle(), threads=1)
        self.addCleanup(scorer.release)
        self.assertEqual((scorer.model, scorer.memory),
                         (f"scorer@1+manifest-{self.sha256}+torch-1+transformers-1", 2 << 30))
        cancelled, children = scorer.run_options(), []
        popen, fates = subprocess.Popen, iter(("slow", "broken", "works", "works"))

        def start(argv, **options):
            children.append(popen([argv[0], "-c", SCORER, *argv[3:], next(fates)], **options))
            cancelled.terminate = True  # the caller hangs up while the first child loads
            return children[-1]

        with mock.patch.object(providers.subprocess, "Popen", start):
            for data, run, error in ((PHOTO, cancelled, providers.Cancelled),
                                     (PHOTO, scorer.run_options(), providers.Unavailable)):
                with self.assertRaises(error):
                    scorer.score(data, run)
                self.assertIsNotNone(children[-1].returncode)  # reaped
            for data, error in ((PHOTO, None), (b"text", providers.InvalidInput), (b"", providers.InvalidInput),
                                (PHOTO, None), (b"crash", providers.Unavailable), (PHOTO, None)):
                with self.subTest(data), self.assertRaises(error) if error else contextlib.nullcontext():
                    self.assertEqual(scorer.score(data, scorer.run_options()), {"aesthetic": 2.5, "technical": 3.5})
        self.assertEqual(len(children), 4)
        scorer.release()
        self.assertIsNotNone(children[-1].returncode)


if __name__ == "__main__":
    unittest.main()
