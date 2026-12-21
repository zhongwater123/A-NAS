"""Background photo requests do not start another stage after cancellation."""

import sys
import unittest
from collections import Counter
from io import BytesIO
from threading import Event
from types import SimpleNamespace
from unittest.mock import patch

from anas_ai import providers, worker

try:
    import numpy
    from PIL import Image
except ImportError:  # The worker's standard-library-only tests still run.
    numpy = Image = None


class Run:
    """Observe the real watcher's assignment, not just a simulated timeout."""

    def __init__(self):
        self.stopped = Event()

    @property
    def terminate(self):
        return self.stopped.is_set()

    @terminate.setter
    def terminate(self, value):
        if value:
            self.stopped.set()


class PhotoRequest:
    """Only native model/geometry calls are stand-ins; cancellation runs through watched."""

    def __init__(self, kind, stage, jpeg):
        self.kind, self.jpeg = kind, jpeg
        self.calls, self.sessions = Counter(), {}
        self.prepare(stage)
        if kind == "object":
            detector = object.__new__(providers.OnnxDetector)
            detector._load = lambda: self.session(
                "object load", [numpy.array([[1]]), numpy.array([[[0, 0, 320, 320]]]), numpy.array([[0.91]])],
            )
        elif kind == "face":
            detector = object.__new__(providers.FaceProvider)
            detector.kind = "arcface"
            detector._load_detector = self.face_detector
            detector._load_embedder = lambda: self.session("recognizer load", [numpy.ones((3, 128), numpy.float32)])
        elif kind == "pet":
            provider = object.__new__(providers.AnimalProvider)
            provider.model = "fixture"
            provider.run_options = lambda: self.run
            provider._load = lambda: self.session("pet load", [numpy.ones((3, 128), numpy.float32)])
            detector = worker.Boxed(provider, [[0.1, 0.1, 0.4, 0.4]] * 3)
        self.detector = detector
        if kind != "pet":
            detector.model = "fixture"
            detector.run_options = lambda: self.run

    def prepare(self, stage):
        self.stage = stage
        self.entered, self.run = Event(), Run()
        self.calls.clear()

    def step(self, name):
        self.calls[name] += 1
        if name == self.stage:
            self.entered.set()
            if not self.run.stopped.wait(5):
                raise AssertionError("watcher did not mark request cancelled")

    def session(self, name, output):
        if name not in self.sessions:
            self.step(name)

            def native(_names, _feeds, run):
                self.step("native")
                if run.terminate:
                    raise RuntimeError("native run cancelled")
                return output

            self.sessions[name] = SimpleNamespace(run=native, get_inputs=lambda: [SimpleNamespace(name="images")])
        return self.sessions[name]

    def face_detector(self):
        if "detector" not in self.sessions:
            self.step("face load")

            def detect(_):
                self.step("face detect")
                landmarks = [value for point in providers.FACE_TEMPLATE for value in point]
                row = [0, 0, 32, 32, *landmarks, 0.99]
                return None, numpy.asarray([row] * 3)

            self.sessions["detector"] = SimpleNamespace(
                setInputSize=lambda _: self.step("face size"), detect=detect,
            )
        return self.sessions["detector"]

    def image(self, step, shape):
        self.step(step)
        return numpy.zeros(shape, numpy.uint8)

    def reply(self):
        real_pixels = providers.detector_pixels

        def pixels(data):
            result = real_pixels(data)
            self.step("pixels")
            return result

        cv2 = SimpleNamespace(
            IMREAD_COLOR=1, INTER_AREA=1, INTER_LINEAR=1,
            imdecode=lambda *_args: self.image("decode", (120, 160, 3)),
            warpAffine=lambda *_args, **_kw: self.image("crop", (112, 112, 3)),
            resize=lambda *_args, **_kw: self.image("crop", (224, 224, 3)),
            dnn=SimpleNamespace(blobFromImages=lambda *_a, **_kw: self.image("blob", (3, 3, 112, 112))),
        )
        with (patch.dict(sys.modules, cv2=cv2), patch.object(providers, "detector_pixels", pixels),
              patch.object(worker, "hung_up", lambda _: self.entered.is_set())):
            return worker.watched(self.detector, self.jpeg, object(), "result")


@unittest.skipIf(numpy is None, "photo cancellation tests need NumPy and Pillow")
class PhotoCancellationTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with BytesIO() as data:
            Image.new("RGB", (160, 120), (30, 60, 20)).save(data, "JPEG")
            cls.jpeg = data.getvalue()

    def test_no_next_stage_after_cancellation(self):
        for kind, stop, expected in (
            ("object", "pixels", {"pixels": 1}),
            ("face", "decode", {"decode": 1}),
            ("face", "crop", {"decode": 1, "face load": 1, "face size": 1, "face detect": 1, "crop": 1}),
            ("face", "blob", {"decode": 1, "face load": 1, "face size": 1, "face detect": 1, "crop": 3,
                               "recognizer load": 1, "blob": 1}),
            ("pet", "crop", {"decode": 1, "crop": 1}),
            ("object", "object load", {"pixels": 1, "object load": 1}),
            # Setting the size computes nothing, so it is not checked on its own.
            ("face", "face load", {"decode": 1, "face load": 1, "face size": 1}),
            ("face", "face size", {"decode": 1, "face load": 1, "face size": 1}),
            ("face", "recognizer load", {"decode": 1, "face load": 1, "face size": 1, "face detect": 1, "crop": 3,
                                          "recognizer load": 1}),
            ("pet", "pet load", {"decode": 1, "crop": 3, "pet load": 1}),
        ):
            with self.subTest(kind=kind, stage=stop):
                req = PhotoRequest(kind, stop, self.jpeg)
                self.assertIsNone(req.reply())
                self.assertTrue(req.run.terminate)
                self.assertEqual(req.calls, expected)

    def test_already_running_inference_and_warm_retry(self):
        for kind, stage, count in (("object", "pixels", 1), ("face", "crop", 3), ("pet", "crop", 3)):
            with self.subTest(kind=kind):
                req = PhotoRequest(kind, None, self.jpeg)
                original = req.reply()
                self.assertTrue(original["ok"])
                self.assertEqual(len(original["result"]), count)
                for cancellation, expected_calls in ((stage, 0), ("native", 1)):
                    req.prepare(cancellation)
                    self.assertIsNone(req.reply())
                    self.assertTrue(req.run.terminate)
                    self.assertEqual(req.calls["native"], expected_calls)
                    self.assertFalse(any(call.endswith(" load") for call in req.calls))
                req.prepare(None)
                self.assertEqual(req.reply(), original)
                self.assertEqual(req.calls["native"], 1)
                self.assertFalse(any(call.endswith(" load") for call in req.calls))


if __name__ == "__main__":
    unittest.main()
