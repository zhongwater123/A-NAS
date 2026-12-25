"""The keyframe Worker derives both measures from a single image decode."""

import importlib.util
import io
import unittest
from unittest.mock import patch

RUNTIME = bool(importlib.util.find_spec("numpy") and importlib.util.find_spec("PIL"))

if RUNTIME:
    import numpy as np
    from PIL import Image

    from anas_videocut import worker
    from anas_videocut.algo import picture


@unittest.skipUnless(RUNTIME, "NumPy and Pillow are in the AI runtime")
class KeyframeDecodeTest(unittest.TestCase):
    def test_one_decode_preserves_grid_blocking_and_full_size_light(self):
        for mode, size, color in (("RGB", (512, 286), (42, 63, 75)), ("L", (512, 910), 59),
                                  ("CMYK", (155, 203), (9, 136, 72, 40))):
            with self.subTest(mode=mode):
                raw = io.BytesIO()
                image = Image.new(mode, size, color)
                # A plain bottom region and a different top give the
                # detector its own resized input, not the full-size mean.
                image.paste((0,) * len(image.getbands()) if mode != "L" else 0, (0, 0, size[0], size[1] // 2))
                image.save(raw, format="JPEG")
                jpeg = raw.getvalue()
                with Image.open(io.BytesIO(jpeg)) as source:
                    full = source.convert("L")
                expected = {"blocked": picture.blocked(np.asarray(full.resize(picture.GRID), dtype=np.float32)),
                            "light": round(float(np.asarray(full, dtype=np.float32).mean()), 3)}
                with patch.object(Image, "open", wraps=Image.open) as opening:
                    result = worker.op_quality_part({"kind": "keyframe"}, {"jpeg": np.frombuffer(jpeg, np.uint8)})
                    self.assertEqual(result, expected)
                    self.assertEqual(opening.call_count, 1)

    def test_invalid_image_keeps_decode_failure_before_measurement(self):
        with patch.object(picture, "blocked") as detector, self.assertRaises(OSError):
            worker.op_quality_part({"kind": "keyframe"}, {"jpeg": np.frombuffer(b"not a JPEG", np.uint8)})
        detector.assert_not_called()
