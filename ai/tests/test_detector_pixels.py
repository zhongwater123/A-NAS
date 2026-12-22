"""Check object detector input without loading a model or reading any photo."""

import importlib.util
import io
import unittest

from anas_ai import providers

RUNTIME = bool(importlib.util.find_spec("numpy") and importlib.util.find_spec("PIL"))

if RUNTIME:
    import numpy as np
    from PIL import Image, ImageOps


@unittest.skipUnless(RUNTIME, "detector input tests need NumPy and Pillow")
class DetectorPixelsTest(unittest.TestCase):
    def check_pixels(self, width, height, mode, format_, orientation=None):
        y, x = np.ogrid[:height, :width]
        values = (7 * x + 11 * y + (x // 31) * (y // 53)).astype(np.uint8)
        channels = np.stack([values, values ^ 254, np.flip(values, axis=0)], axis=-1)
        args = {"quality": 92} if format_ == "JPEG" else {}
        with Image.fromarray(channels).convert(mode) as fixture, io.BytesIO() as stream:
            if orientation is not None:
                exif = fixture.getexif()
                exif[274] = orientation
                args["exif"] = exif
            fixture.save(stream, format_, **args)
            data = stream.getvalue()

        # The previous preprocessing is the oracle: reorient, convert to RGB,
        # resize and normalize. The whole tensor must agree, not just its size.
        with Image.open(io.BytesIO(data)) as opened:
            old = ImageOps.exif_transpose(opened).convert("RGB").resize((640, 640), Image.Resampling.BILINEAR)
        expected = (np.asarray(old, dtype=np.float32) / 255.0).transpose(2, 0, 1)[None]
        got = providers.detector_pixels(data)
        self.assertEqual(got.shape, (1, 3, 640, 640))
        self.assertEqual(got.dtype, np.float32)
        self.assertEqual(got.strides, expected.strides)
        np.testing.assert_array_equal(got, expected)

    def test_upright_photo_service_jpeg_at_its_input_cap(self):
        self.check_pixels(1600, 800, "RGB", "JPEG")

    def test_exif_rotations_and_reflections(self):
        for orientation in range(1, 9):
            with self.subTest(orientation=orientation):
                self.check_pixels(37, 21, "RGB", "JPEG", orientation)

    def test_non_rgb_images_still_convert_to_rgb_before_resizing(self):
        for mode, format_ in (("L", "JPEG"), ("CMYK", "JPEG"), ("RGBA", "PNG"), ("P", "PNG")):
            with self.subTest(mode=mode):
                self.check_pixels(37, 21, mode, format_, 6)

    def test_empty_and_broken_images_are_still_invalid(self):
        for data in (b"", b"not an image", b"\xff\xd8\x00"):
            with self.subTest(data=data), self.assertRaisesRegex(providers.InvalidInput, "^not an image:"):
                providers.detector_pixels(data)
