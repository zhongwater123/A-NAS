"""Stage 7's NAS bundle: which photos go in, and the manifest."""

import os
import tempfile
import unittest

from eval import memories_nas_pack as pack


class PackTest(unittest.TestCase):
    def test_every_pick_and_cover_of_every_story_once(self):
        stories = [{"user": "u", "picks": ["camroll:u/1", "camroll:u/2"], "cover": "camroll:u/2"},
                   {"user": "u", "picks": ["camroll:u/2", "camroll:u/3"], "cover": "camroll:u/4"},
                   {"user": "v", "picks": ["camroll:v/9"], "cover": "camroll:v/9"}]
        self.assertEqual(pack.story_photos(stories), {"u": ["1", "2", "3", "4"], "v": ["9"]})

    def test_manifest_lists_files_with_hash_and_size_but_not_itself(self):
        with tempfile.TemporaryDirectory() as root:
            os.makedirs(os.path.join(root, "data"))
            with open(os.path.join(root, "data", "x.txt"), "wb") as file:
                file.write(b"abc")
            with open(os.path.join(root, "MANIFEST.txt"), "w", encoding="utf-8") as file:
                file.write("old")
            lines = pack.manifest(root)
        self.assertEqual(len(lines), 1)
        self.assertTrue(lines[0].startswith("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"))
        self.assertTrue(lines[0].endswith("3  data/x.txt"))


if __name__ == "__main__":
    unittest.main()
