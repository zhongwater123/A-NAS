"""The real providers of image vectors, objects, faces and animals, with stand-ins for the runtimes they load.

The real models have their own tests: test_model, test_detector_model and test_scorer_model.
"""

import hashlib
import importlib.metadata
import sys
import tempfile
import unittest
import weakref
from types import SimpleNamespace
from unittest import mock

from anas_ai import providers
from tests.test_worker import pinned

try:
    import numpy as np
except ImportError:  # CI installs NumPy; standard-library-only runs may omit it.
    np = None

DIGEST = hashlib.sha256(b"weights").hexdigest()[:12]
VECTOR = "mpkZP83MTD8="  # [0.6, 0.8], which is [3, 4] normalised, as little-endian float32
BOXES = [[0, 0, 0.5, 0.5], [0.5, 0.5, 1, 1]]
# x, y, width and height, five landmarks and the score, in a photo of 256 x 128.
FACES = [[16, 16, 64, 64, 32, 32, 64, 32, 48, 48, 40, 64, 56, 64, 0.8],
         [-32, 64, 512, 96, 32, 32, 64, 32, 48, 48, 40, 64, 56, 64, 0.95], [0] * 14 + [0.79]]
LANDMARKS = [0.125, 0.25, 0.25, 0.25, 0.1875, 0.375, 0.15625, 0.5, 0.21875, 0.5]
FOUND = [{"box": [0.0, 0.5, 1.0, 1.0], "landmarks": LANDMARKS, "score": 0.95, "vector": VECTOR},
         {"box": [0.0625, 0.125, 0.3125, 0.625], "landmarks": LANDMARKS, "score": 0.8, "vector": VECTOR}]
# Each kind of provider: the steps of a photo with two faces or animals on its
# way through it, and what it finds.
KINDS = {
    "objects": (["prepare", "load objects", "run"], [[1, 0.9, 0.0, 0.0, 0.5, 0.5]]),
    "arcface": (["decode", "load yunet", "detect", "crop", "crop", "load arcface", "prepare", "run"], FOUND),
    "sface": (["decode", "load yunet", "detect", "crop", "crop", "load sface", "run", "run"], FOUND),
    "animals": (["decode", "crop", "crop", "load animals", "run"], [VECTOR, VECTOR]),
}


class Model:
    """A loaded model, which a weak reference can watch."""

    def __init__(self, **methods):
        self.__dict__.update(methods)


class SessionOptions:
    def __init__(self):
        self.entries = {}

    def add_session_config_entry(self, name, value):
        self.entries[name] = value


class Runtimes:
    """Stand-ins for OpenCV and ONNX Runtime that note each step; the caller hangs up during the one named stop."""

    def __init__(self, stop=None):
        self.stop, self.run, self.broken = stop, providers.RunHandle(), False
        self.steps, self.models, self.options, self.fed = [], [], [], []
        self.cv2 = SimpleNamespace(
            __version__="4.12", IMREAD_COLOR=1, INTER_AREA=3, INTER_LINEAR=1, setNumThreads=self.options.append,
            imdecode=lambda data, _flags: self.step("decode", np.zeros((128, 256, 3), np.uint8) if data.size else None),
            warpAffine=lambda _image, _matrix, size, **_: self.step("crop", np.zeros((*size, 3), np.uint8)),
            resize=lambda _image, size, **_: self.step("crop", np.full((*size, 3), (0, 51, 255), np.uint8)),
            dnn=SimpleNamespace(blobFromImages=lambda crops, *_, **__: self.step("prepare", np.zeros((len(crops), 3)))),
            FaceDetectorYN=SimpleNamespace(create=lambda path, *_: self.load(path, Model(
                setInputSize=self.fed.append, detect=lambda _image: self.step("detect", (2, np.array(FACES)))))),
            FaceRecognizerSF=SimpleNamespace(create=lambda path, _config: self.load(path, Model(
                feature=lambda _crop: self.step("run", np.array([[3, 4]], np.float32))))))
        self.onnxruntime = SimpleNamespace(
            RunOptions=lambda: self.run, SessionOptions=SessionOptions, InferenceSession=self.session)

    def step(self, name, result=None):
        self.steps.append(name)
        if name == self.stop:
            self.run.terminate = True
        return result

    def load(self, path, model):
        self.models.append(weakref.ref(model))
        return self.step("load " + path.rpartition("/")[2], model)

    def session(self, path, options, providers):
        def run(_names, feeds, run):
            self.fed.append(feeds)
            self.step("run")
            if run.terminate or self.broken:
                raise RuntimeError("the run failed")
            if path.endswith("objects"):
                return np.array([[1]]), np.array([[[0, 0, 320, 320]]]), np.array([[0.9]])
            if path.endswith("arcface"):
                return [np.array([[3, 4]] * len(feeds["pixels"]), np.float32)]
            return [np.array([[[3, 4], [1, 0]]] * 2, np.float32)]  # the CLS token and another

        self.options.append((options.intra_op_num_threads, options.inter_op_num_threads, options.entries))
        return self.load(path, Model(run=run, get_inputs=lambda: [SimpleNamespace(name="pixels")]))


class PhotoProvidersTest(unittest.TestCase):
    def setUp(self):
        self.directory = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(mock.patch.object(importlib.metadata, "version", return_value="1.24"))

    def provider(self, kind, runtimes):
        """A provider of kind on runtimes, and a call of it with one photo."""
        self.enterContext(mock.patch.dict(sys.modules, cv2=runtimes.cv2, onnxruntime=runtimes.onnxruntime))
        self.enterContext(mock.patch.object(
            providers, "detector_pixels", lambda _data: runtimes.step("prepare", np.zeros((1, 3, 640, 640)))))
        if kind == "objects":
            provider = providers.OnnxDetector(*pinned(self.directory, kind), threads=2)
        elif kind == "animals":
            provider = providers.AnimalProvider(*pinned(self.directory, kind, kind="dinov2"), threads=2)
            return provider, lambda photo=b"photo": provider.embed(photo, BOXES, runtimes.run)
        else:
            provider = providers.FaceProvider(
                *pinned(self.directory, "yunet"), *pinned(self.directory, kind, kind=kind), threads=2)
        return provider, lambda photo=b"photo": provider.detect(photo, runtimes.run)

    @unittest.skipIf(np is None, "the providers prepare photos with NumPy")
    def test_a_photo_passes_each_step_once_and_the_models_stay_until_released(self):
        faces = f"yunet@{DIGEST}+%s@{DIGEST}+opencv-4.12%s+s0.8k64"
        for kind, model in (("objects", f"objects@{DIGEST}+ort-1.24+640+s0.05k100"),
                            ("arcface", faces % ("arcface", "+ort-1.24")), ("sface", faces % ("sface", "")),
                            ("animals", f"animals@{DIGEST}+ort-1.24+m1.1")):
            steps, found = KINDS[kind]
            with self.subTest(kind):
                runtimes = Runtimes()
                provider, call = self.provider(kind, runtimes)
                self.assertEqual((provider.model, provider.memory), (model, (2 if "face" in kind else 1) << 20))
                # Only its own kind of handle stops a run of ONNX Runtime.
                self.assertEqual(provider.run_options() is runtimes.run, kind != "sface")
                self.assertEqual(runtimes.steps, [])  # the memory is held only while there is work
                self.assertEqual(call(), found)
                self.assertEqual(runtimes.steps, steps)
                call()
                self.assertEqual(runtimes.steps, steps + [step for step in steps if "load" not in step])
                # docs/investigations/2026-10-13-idle-detection-used-one-core.md
                sleeping = (2, 1, {"session.intra_op.allow_spinning": "0"})
                self.assertEqual(runtimes.options, {"arcface": [2, sleeping], "sface": [2]}.get(kind, [sleeping]))
                provider.release()
                self.assertEqual({model() for model in runtimes.models}, {None})
                runtimes.steps.clear()
                self.assertEqual(call(), found)
                self.assertEqual(runtimes.steps, steps)
                if kind == "animals":
                    # Blue, green and red of a crop as ImageNet's normalised red, green and blue.
                    pixel = runtimes.fed[0]["pixels"][1, :, 0, 0]
                    np.testing.assert_allclose(pixel, [2.2489, -1.1429, -1.8044], atol=1e-4)
                elif "face" in kind:
                    self.assertEqual(runtimes.fed[0], (256, 128))
                    with mock.patch.object(providers, "MAX_FACES", 1):
                        self.assertEqual(call(), found[:1])

    @unittest.skipIf(np is None, "the providers prepare photos with NumPy")
    def test_a_caller_that_hangs_up_ends_the_work_at_the_next_step_and_leaves_no_model(self):
        for kind, (steps, _) in KINDS.items():
            for stop in dict.fromkeys(steps):
                with self.subTest(kind, stop=stop):
                    runtimes = Runtimes(stop)
                    provider, call = self.provider(kind, runtimes)
                    try:
                        call()
                    except providers.Cancelled as error:
                        kept = error  # with its traceback, as the Worker's thread hands it over
                    self.assertEqual(runtimes.steps, steps[:steps.index(stop) + 1])
                    provider.release()
                    self.assertIsNotNone(kept.__traceback__)
                    # SFace's recognizer alone lives on in the traceback, which the Worker drops.
                    freed = [model() is None for model in runtimes.models[:1 if kind == "sface" else None]]
                    self.assertTrue(all(freed), freed)
                    del kept

    @unittest.skipIf(np is None, "the providers prepare photos with NumPy")
    def test_a_run_that_fails_is_not_taken_for_a_cancelled_one(self):
        for kind in KINDS:
            runtimes = Runtimes()
            _, call = self.provider(kind, runtimes)
            with self.subTest(kind):
                if kind != "objects":  # whose preparation has its own test
                    with self.assertRaises(providers.InvalidInput):
                        call(b"")
                if kind != "sface":
                    runtimes.broken = True
                    with self.assertRaisesRegex(RuntimeError, "the run failed"):
                        call()

    def test_a_runtime_that_cannot_serve_is_unavailable(self):
        missing = importlib.metadata.PackageNotFoundError("onnxruntime")
        no_onnx = mock.patch.object(importlib.metadata, "version", side_effect=missing)
        no_opencv, no_mediapipe = mock.patch.dict(sys.modules, cv2=None), mock.patch.dict(sys.modules, mediapipe=None)
        damaged = {"sha256": "0" * 64}
        for provider, files, broken, reason in (
                (providers.OnnxDetector, [damaged], no_onnx, "SHA-256"),
                (providers.AnimalProvider, [{"kind": "dinov2", **damaged}], no_onnx, "SHA-256"),
                (providers.FaceProvider, [damaged, {"kind": "arcface"}], no_onnx, "SHA-256"),
                (providers.FaceProvider, [{}, {"kind": "arcface", **damaged}], no_onnx, "SHA-256"),
                (providers.OnnxDetector, [{}], no_onnx, "no ONNX Runtime"),
                (providers.AnimalProvider, [{"kind": "dinov2"}], no_onnx, "onnxruntime"),
                (providers.AnimalProvider, [{"kind": "dinov2"}], no_opencv, "cannot load OpenCV"),
                (providers.AnimalProvider, [{"kind": "clip"}], no_onnx, "kind 'clip'"),
                (providers.FaceProvider, [{}, {"kind": "arcface"}], no_onnx, "no ONNX Runtime"),
                (providers.FaceProvider, [{}, {"kind": "sface"}], no_opencv, "cannot load OpenCV"),
                (providers.FaceProvider, [{}, {}], no_onnx, "kind None"),
                (providers.MediaPipeProvider, [{}], no_mediapipe, "cannot load MediaPipe")):
            paths = [path for n, fields in enumerate(files) for path in pinned(self.directory, f"model{n}", **fields)]
            with (self.subTest(provider.__name__, reason=reason), mock.patch.dict(sys.modules, cv2=Runtimes().cv2),
                  broken, self.assertRaisesRegex(providers.Unavailable, reason)):
                provider(*paths)

    def test_images_and_queries_are_embedded_through_mediapipe(self):
        embedder = mock.Mock()
        embedder.embed_text.return_value = embedder.embed_image.return_value = SimpleNamespace(
            embeddings=[SimpleNamespace(embedding=[1, 0])])
        options = SimpleNamespace(BaseOptions=dict, UniversalEmbedderOptions=dict, UniversalEmbedder=SimpleNamespace(
            create_from_options=mock.Mock(return_value=embedder)))
        model, manifest = pinned(self.directory, "gemma")
        with mock.patch.dict(sys.modules, {
                "mediapipe": SimpleNamespace(__version__="0.10"),
                "mediapipe.tasks.python.core.base_options": options,
                "mediapipe.tasks.python.retrieval.universal_embedder": options}):
            provider = providers.MediaPipeProvider(model, manifest, cache_dir="/cache")
        options.UniversalEmbedder.create_from_options.assert_called_once_with({
            "base_options": {"model_asset_path": model}, "l2_normalize": True, "vision_tokens_per_image": 70,
            "cache_dir": "/cache"})
        self.assertEqual((provider.model, provider.dimensions, provider.memory),
                         (f"gemma@{DIGEST}+mediapipe-0.10+tok70+l2", 2, 1 << 20))
        self.assertEqual(provider.embed_query("猫"), [1.0, 0.0])
        embedder.embed_text.assert_called_with("task: search result | query: 猫")
        self.assertEqual(provider.embed_image(b"photo"), [1.0, 0.0])
        for error in (RuntimeError, ValueError):
            embedder.embed_image.side_effect = error("not an image")
            with self.assertRaisesRegex(providers.InvalidInput, "not an image"):
                provider.embed_image(b"text")


if __name__ == "__main__":
    unittest.main()
