"""The labelling pages find their photos wherever the page is written."""

import os
import tempfile
import unittest
import urllib.parse

try:
    import numpy  # noqa: F401
except ImportError:  # make ai-test runs on the standard library; the evaluation needs this
    raise unittest.SkipTest("the evaluation needs NumPy") from None

from eval import memories_label as label


class PhotoUrlTest(unittest.TestCase):
    def test_a_page_at_any_depth_points_at_the_photo(self):
        with tempfile.TemporaryDirectory() as root:
            photo = os.path.join(root, label.CAMROLL, "1@N00", "images", "a #1 50%.jpg")
            for out in ("r5v3", "labels/r5v3", "runs/memories/labels/r5v3", "."):
                folder = os.path.join(root, *out.split("/"))
                url = label.photo_url(folder, root, "1@N00", "a #1 50%.jpg")
                self.assertEqual(urllib.parse.urlsplit(url).fragment, "")
                self.assertEqual(os.path.normpath(os.path.join(folder, urllib.parse.unquote(url))), os.path.normpath(photo))

    @unittest.skipUnless(os.name == "nt", "drives are a Windows matter")
    def test_a_page_on_another_drive_uses_the_whole_address(self):
        url = label.photo_url("Z:\\labels", "C:\\datasets", "u", "a.jpg")
        self.assertEqual(url, f"file:///C:/datasets/{label.CAMROLL}/u/images/a.jpg")


if __name__ == "__main__":
    unittest.main()
