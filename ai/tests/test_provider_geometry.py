"""What the models are given of a photo and what is kept of their boxes: known answers without a model (#427)."""

import importlib.util
import io
import unittest

from anas_ai import providers

try:
    import numpy as np
except ImportError:  # CI installs NumPy; standard-library-only runs may omit it.
    np = None


class KeptBoxesTest(unittest.TestCase):
    def test_keeps_the_best_boxes_above_the_score_and_inside_the_image(self):
        box = [0.1, 0.2, 0.3, 0.4]
        self.assertEqual(
            providers.kept_boxes([1, 2, 3], [box, [-0.1, 0.123456, 1.5, 1], box], [0.05, 0.98765, 0.0499]),
            [[2, 0.9877, 0.0, 0.1235, 1.0, 1], [1, 0.05, *box]])
        kept = providers.kept_boxes(list(range(101)), [box] * 101, [0.1 + n / 1000 for n in range(101)])
        self.assertEqual([label for label, *_ in kept], list(range(100, 0, -1)))


@unittest.skipIf(np is None, "geometry tests need NumPy")
class GeometryTest(unittest.TestCase):
    def test_a_face_is_moved_onto_the_template_and_never_mirrored(self):
        points = np.array([[1, 2], [5, 2], [2, 6], [-1, 3], [4, -2]])
        corners = np.array([[-2, -1], [-2, 1], [2, -1], [2, 1]])
        cos, sin = 2 * np.cos(np.deg2rad(1)), 2 * np.sin(np.deg2rad(1))
        for name, source, target, expected in (
                ("a quarter turn, twice the size, shifted by (7, -3)", points,
                 [[3, -1], [3, 7], [-5, 1], [1, -5], [11, 5]], [[0, -2, 7], [2, 0, -3]]),
                ("a turn of one degree", points, points @ [[cos, sin], [-sin, cos]] + [7, -3],
                 [[cos, -sin, 7], [sin, cos, -3]]),
                # The best proper similarity of a mirrored rectangle shrinks it instead.
                ("a reflection", corners, corners * [1, -1], [[0.6, 0, 0], [0, 0.6, 0]]),
                # Float32 holds these exactly; rounding during the fit would show.
                ("float32 landmarks", (points / 4).astype(np.float32),
                 (points / 4 @ [[0.75, 1], [-1, 0.75]] + [7, -3]).astype(np.float32), [[0.75, -1, 7], [1, 0.75, -3]])):
            with self.subTest(name):
                np.testing.assert_allclose(providers.similarity_transform(source, target), expected, rtol=0, atol=1e-12)

    def test_an_animal_is_cut_out_as_a_square_with_a_margin_inside_the_image(self):
        landscape = np.arange(80 * 120 * 3).reshape(80, 120, 3)
        portrait = np.arange(120 * 80 * 3).reshape(120, 80, 3)
        for image, box, rows, columns in (
                # A 20 x 20 box becomes a 22 x 22 square with a 10% margin.
                (landscape, [0.25, 0.25, 5 / 12, 0.5], (19, 41), (29, 51)),
                (landscape, [0, 0, 1 / 6, 0.25], (0, 22), (0, 22)),
                (landscape, [5 / 6, 0.75, 1, 1], (58, 80), (98, 120)),
                # Height dominates; fractional coordinates truncate toward zero.
                (landscape, [0.5, 0.25, 0.55, 0.75], (18, 62), (41, 85)),
                (landscape, [0.5, 0.5, 0.5, 0.5], (39, 40), (59, 60)),
                # The square cannot exceed the shorter side.
                (landscape, [0, 0, 1, 1], (0, 80), (20, 100)), (portrait, [0, 0, 1, 1], (20, 100), (0, 80))):
            with self.subTest(box=box, shape=image.shape):
                np.testing.assert_array_equal(providers.animal_crop(image, box), image[slice(*rows), slice(*columns)])


@unittest.skipUnless(np and importlib.util.find_spec("PIL"), "detector input tests need NumPy and Pillow")
class DetectorPixelsTest(unittest.TestCase):
    def test_a_photo_becomes_the_detectors_upright_rgb_input(self):
        from PIL import Image, ImageOps

        y, x = np.ogrid[:21, :37]
        values = (7 * x + 11 * y).astype(np.uint8)
        channels = np.stack([values, values ^ 254, values[::-1]], axis=-1)
        for mode, form, orientation in (("RGB", "JPEG", 1), ("RGB", "JPEG", 6), ("L", "JPEG", 1), ("P", "PNG", 1)):
            with self.subTest(mode=mode, orientation=orientation), io.BytesIO() as stream:
                photo = Image.fromarray(channels).convert(mode)
                exif = photo.getexif()
                exif[274] = orientation
                photo.save(stream, form, exif=exif)
                upright = ImageOps.exif_transpose(Image.open(stream)).convert("RGB")
                expected = np.asarray(upright.resize((640, 640), Image.Resampling.BILINEAR), dtype=np.float32) / 255
                pixels = providers.detector_pixels(stream.getvalue())
                self.assertEqual(pixels.dtype, np.float32)
                np.testing.assert_array_equal(pixels, expected.transpose(2, 0, 1)[None])
        for data in (b"", b"not an image", b"\xff\xd8\x00"):
            with self.subTest(data), self.assertRaisesRegex(providers.InvalidInput, "not an image"):
                providers.detector_pixels(data)


if __name__ == "__main__":
    unittest.main()
