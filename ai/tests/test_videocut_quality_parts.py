"""The compute Worker prepares a shake part's frames one at a time (the keyframe: test_videocut_keyframe_decode.py)."""

import importlib.util
import json
import unittest

RUNTIME = bool(importlib.util.find_spec("numpy") and importlib.util.find_spec("PIL"))

if RUNTIME:
    import numpy as np

    from anas_videocut import worker
    from anas_videocut.algo import picture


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
