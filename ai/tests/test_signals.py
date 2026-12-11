import io
import unittest

from anas_ai import providers, signals

try:
    import numpy as np
    from PIL import Image
except ImportError:  # make ai-test runs on the standard library
    np = None


class FakeSignalsTest(unittest.TestCase):
    def test_equal_images_give_equal_signals(self):
        fake = signals.FakeSignals()
        run = providers.RunHandle()
        a = fake.signals(b"photo", [[0, 0, 0.5, 0.5]], run)
        self.assertEqual(a, fake.signals(b"photo", [[0, 0, 0.5, 0.5]], run))
        self.assertNotEqual(a["phash"], fake.signals(b"other", [], run)["phash"])
        self.assertEqual(len(a["blink"]), 1)
        self.assertIsNone(fake.signals(b"photo", [], run)["sharpnessFace"])
        with self.assertRaises(providers.InvalidInput):
            fake.signals(b"", [], run)

    def test_face_boxes_are_checked(self):
        self.assertTrue(signals.valid_faces([]))
        self.assertTrue(signals.valid_faces([[0, 0, 1, 1], [0.1, 0.2, 0.3, 0.4]]))
        for bad in (None, [[0, 0, 1]], [[0.5, 0, 0.4, 1]], [[0, 0, 1, 1.5]], [[True, 0, 1, 1]],
                    [[0, 0, 1, 1]] * (signals.MAX_SIGNAL_FACES + 1)):
            self.assertFalse(signals.valid_faces(bad), bad)


@unittest.skipIf(np is None, "the pixel signals need NumPy and Pillow")
class PixelSignalsTest(unittest.TestCase):
    """The Worker's S1 is the offline experiment's (ai/eval/memories_signals.py)."""

    def image(self, seed=3, size=(400, 300)):
        rng = np.random.default_rng(seed)
        pixels = rng.integers(0, 256, size=(size[1], size[0], 3), dtype=np.uint8)
        pixels[:, : size[0] // 2] //= 8  # a soft dark half and a busy bright one
        out = io.BytesIO()
        Image.fromarray(pixels).save(out, "JPEG", quality=92)
        return out.getvalue()

    def test_pixels_match_the_offline_experiment(self):
        try:
            from eval import memories_signals as offline
            from eval.memories_types import Face
        except ImportError:
            self.skipTest("the evaluation is not importable here")
        data = self.image()
        faces = [[0.55, 0.1, 0.85, 0.6], [0.0, 0.0, 0.05, 0.05]]
        found = signals.pixel_signals(data, faces)
        image = offline.grey(data)
        height, width = image.shape
        boxes = [Face(box=box) for box in signals.pixel_boxes(faces, width, height)]
        self.assertAlmostEqual(found["sharpness"], offline.sharpness(image))
        self.assertAlmostEqual(found["sharpnessTiles"], offline.tile_sharpness(image))
        self.assertAlmostEqual(found["sharpnessFace"], offline.face_sharpness(image, boxes))
        expected = offline.exposure(image)
        self.assertAlmostEqual(found["brightness"], expected["brightness"])
        self.assertAlmostEqual(found["clippedHigh"], expected["clipped_high"])
        self.assertAlmostEqual(found["clippedLow"], expected["clipped_low"])

    def test_the_hash_is_imagehashs_phash(self):
        data = self.image(seed=5)
        found = signals.pixel_signals(data)["phash"]
        self.assertRegex(found, "^[0-9a-f]{16}$")
        self.assertEqual(found, signals.pixel_signals(data)["phash"])
        try:
            import imagehash
        except ImportError:
            # Without imagehash to compare to: close copies share most bits.
            out = io.BytesIO()
            Image.open(io.BytesIO(data)).save(out, "JPEG", quality=60)
            other = signals.pixel_signals(out.getvalue())["phash"]
            self.assertLessEqual(bin(int(found, 16) ^ int(other, 16)).count("1"), 8)
            return
        grey = Image.fromarray(signals.grey(data).astype(np.uint8))
        self.assertEqual(found, str(imagehash.phash(grey)))

    def test_the_provider_without_models_gives_nulls(self):
        provider = signals.SignalsProvider()
        found = provider.signals(self.image(), [[0.5, 0.1, 0.9, 0.6]], provider.run_options())
        self.assertIsNone(found["nsfw"])
        self.assertIsNone(found["blink"])
        self.assertEqual(provider.model, signals.PIXELS_VERSION)
        with self.assertRaises(providers.InvalidInput):
            provider.signals(b"not an image", [], provider.run_options())


    def test_classifiers_get_onnx_runtime_run_options(self):
        # session.run refuses anything but RunOptions (the real models showed it).
        try:
            import onnxruntime
        except ImportError:
            self.skipTest("no ONNX Runtime")

        class Classifier:
            name, model, memory = "stub", "stub@0", 0

            def score(self, data, run):
                if not isinstance(run, onnxruntime.RunOptions):
                    raise TypeError(type(run))
                return 0.25

        provider = signals.SignalsProvider([Classifier()])
        found = provider.signals(self.image(), [], provider.run_options())
        self.assertEqual(found["nsfw"], {"stub": 0.25})


if __name__ == "__main__":
    unittest.main()
