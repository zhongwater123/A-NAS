"""The compute Worker's quality parts avoid repeating image preparation."""

import importlib.util
import io
import json
import unittest
from unittest.mock import patch

RUNTIME = bool(importlib.util.find_spec("numpy") and importlib.util.find_spec("PIL"))

if RUNTIME:
    import numpy as np
    from PIL import Image, UnidentifiedImageError

    from anas_montage import worker
    from anas_montage.domain import picture


@unittest.skipUnless(RUNTIME, "NumPy and Pillow are in the AI runtime")
class QualityPartsTest(unittest.TestCase):
    def test_incremental_moves_preserve_old_pairs(self):
        rng = np.random.default_rng(12)
        base = rng.integers(0, 256, size=(192, 340), dtype=np.uint8)
        frames = np.stack([base[i:i + 180, 2 * i:2 * i + 320] for i in range(9)])
        window = np.hanning(180)[:, None] * np.hanning(320)[None, :]
        for source in (frames, frames.astype(np.float32) / 7 - 11.25, np.zeros_like(frames)):
            for count in (0, 1, 2, len(source)):
                with self.subTest(dtype=source.dtype, count=count):
                    selected = source[:count]
                    cast = selected.astype(np.float32)
                    want = [list(picture.shift(cast[i] * window, cast[i + 1] * window)) for i in range(len(cast) - 1)]
                    got = worker.op_quality_part({"kind": "shake"}, {"frames": selected})["moves"]
                    self.assertEqual(json.dumps(got), json.dumps(want))

    def test_shake_does_not_upcast_the_entire_block(self):
        shapes = []

        class TrackedFrames(np.ndarray):
            def astype(self, *args, **kwargs):
                shapes.append(self.shape)
                return super().astype(*args, **kwargs)

        frames = np.zeros((4, 180, 320), np.uint8).view(TrackedFrames)
        self.assertEqual(worker.moves(frames), [[0.0, 0.0]] * 3)
        self.assertNotIn(frames.shape, shapes)
        self.assertTrue(all(shape == (180, 320) for shape in shapes))

    def test_keyframe_keeps_both_measurements_with_one_decode(self):
        rng = np.random.default_rng(17)
        pixels = rng.integers(5, 100, size=(289, 512, 3), dtype=np.uint8)
        pixels[197:, 36:408, :] = (135, 155, 175)
        data = io.BytesIO()
        Image.fromarray(pixels).save(data, format="JPEG", quality=85)
        jpeg = data.getvalue()

        with Image.open(io.BytesIO(jpeg)) as image:
            grey = image.convert("L")
            reduced = np.asarray(grey.resize(picture.GRID), dtype=np.float32)
            light = round(float(np.asarray(grey, dtype=np.float32).mean()), 3)
            blocked = picture.blocked(reduced)
        self.assertNotEqual(light, round(float(reduced.mean()), 3))
        self.assertGreater(blocked, 0.0)

        with patch.object(Image, "open", wraps=Image.open) as opens:
            result = worker.op_quality_part({"kind": "keyframe"}, {"jpeg": np.frombuffer(jpeg, dtype=np.uint8)})
        self.assertEqual(result, {"blocked": blocked, "light": light})
        self.assertEqual(opens.call_count, 1)

    def test_non_image_is_still_rejected(self):
        with self.assertRaises(UnidentifiedImageError):
            worker.op_quality_part({"kind": "keyframe"}, {"jpeg": np.frombuffer(b"not a jpeg", dtype=np.uint8)})
