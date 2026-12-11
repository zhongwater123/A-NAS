"""Team library: capture times guessed for photos that have none (no photos needed)."""

import unittest
from datetime import datetime, timedelta

try:
    import numpy  # noqa: F401
    import PIL  # noqa: F401
except ImportError:  # make ai-test runs on the standard library; the evaluation needs these
    raise unittest.SkipTest("the evaluation needs NumPy and Pillow") from None

from eval import memories_teamlib as teamlib


class IphoneTimeTest(unittest.TestCase):
    def test_between_two_dated_neighbours(self):
        noon = datetime(2026, 5, 3, 12)
        self.assertEqual(teamlib.iphone_time(15, {10: noon, 20: noon + timedelta(hours=2)}), noon + timedelta(hours=1))

    def test_no_time_when_the_numbers_run_backwards_or_far_apart(self):
        noon = datetime(2026, 5, 3, 12)
        # Numbers reset or two phones: the higher number was taken months earlier.
        self.assertIsNone(teamlib.iphone_time(15, {10: noon, 20: noon - timedelta(days=90)}))
        self.assertIsNone(teamlib.iphone_time(15, {10: noon, 20: noon + timedelta(hours=30)}))
        self.assertIsNone(teamlib.iphone_time(25, {10: noon, 20: noon}))  # no later neighbour


class GpsTimeTest(unittest.TestCase):
    def write(self, clock):
        """A JPEG whose GPS block has a date stamp and clock as the time stamp."""
        import tempfile
        from pathlib import Path

        from PIL import Image

        path = Path(tempfile.mkdtemp()) / "fix.jpg"
        exif = Image.Exif()
        exif.get_ifd(0x8825).update({29: "2025:08:05", 7: clock})
        Image.new("RGB", (8, 8)).save(path, exif=exif)
        return path

    def test_a_fix_gives_its_utc_time(self):
        from datetime import UTC

        from PIL.TiffImagePlugin import IFDRational

        path = self.write((IFDRational(9, 1), IFDRational(30, 1), IFDRational(15, 1)))
        self.assertEqual(teamlib.gps_time(path), datetime(2025, 8, 5, 9, 30, 15, tzinfo=UTC))

    def test_a_time_stamp_of_zero_over_zero_is_no_time(self):
        # Phones without a fix often write 0/0; Pillow reads it as NaN, or a division
        # by zero, and either used to stop the whole fill.
        from PIL.TiffImagePlugin import IFDRational

        path = self.write((IFDRational(0, 0), IFDRational(0, 0), IFDRational(0, 0)))
        self.assertIsNone(teamlib.gps_time(path))


if __name__ == "__main__":
    unittest.main()
