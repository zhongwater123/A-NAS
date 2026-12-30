"""The labelling pages find their photos wherever the page is written."""

import os
import tempfile
import unittest
import urllib.parse
from unittest import mock

try:
    import numpy  # noqa: F401
except ImportError:  # make ai-test runs on the standard library; the evaluation needs this
    raise unittest.SkipTest("the evaluation needs NumPy") from None

from eval import memories_label as label


class PhotoUrlTest(unittest.TestCase):
    def test_a_page_at_any_depth_or_on_another_drive_points_at_the_photo(self):
        with tempfile.TemporaryDirectory() as root:
            photo = os.path.join(root, label.CAMROLL, "1@N00", "images", "a #1 50%.jpg")
            for out in ("r5v3", "runs/memories/labels/r5v3", "."):
                folder = os.path.join(root, *out.split("/"))
                url = label.photo_url(folder, root, "1@N00", "a #1 50%.jpg")
                self.assertEqual(urllib.parse.urlsplit(url).fragment, "")
                self.assertEqual(os.path.normpath(os.path.join(folder, urllib.parse.unquote(url))),
                                 os.path.normpath(photo))
            # On Windows the page may be on another drive.
            with mock.patch.object(label.os.path, "relpath", side_effect=ValueError):
                url = label.photo_url(root, root, "1@N00", "a.jpg")
            self.assertRegex(url, r"^file:///.+/1(@|%40)N00/images/a\.jpg$")


if __name__ == "__main__":
    unittest.main()
