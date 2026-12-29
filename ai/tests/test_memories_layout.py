"""V1's composition check: the perceptual hash, the lines pick draws with it, and the command that hashes a set."""

import contextlib
import io
import json
import os
import tempfile
import unittest
from datetime import datetime, timedelta
from unittest import mock

try:
    import numpy as np
    from PIL import Image
except ImportError:  # make ai-test runs on the standard library; the evaluation needs these
    raise unittest.SkipTest("the evaluation needs NumPy and Pillow") from None

from eval import memories_data, memories_layout as layout, memories_select as select
from eval.memories_types import Photo


def scene(shift=0, flip=False, seed=0):
    """A 128 x 96 picture: a bright block on a gradient, moved `shift` pixels, or mirrored."""
    a = np.tile(np.linspace(40, 200, 128), (96, 1))
    a[20:60, 30 + shift:70 + shift] = 250
    a += np.random.default_rng(seed).normal(0, 3, a.shape)
    return Image.fromarray(np.clip(a[:, ::-1] if flip else a, 0, 255).astype(np.uint8)).convert("RGB")


def distance(a, b):
    return (a ^ b).bit_count()


class LayoutTest(unittest.TestCase):
    def test_same_composition_is_close_and_a_different_one_is_not(self):
        base = layout.phash(scene())
        # PHASH_BITS was set on this definition; a wrongly scaled row of the DCT changes this hash.
        self.assertEqual(f"{layout.phash(scene(shift=20)):016x}", "0898676798677798")
        self.assertLessEqual(distance(base, layout.phash(scene(shift=2, seed=1))), layout.PHASH_BITS)
        self.assertGreater(distance(base, layout.phash(scene(flip=True))), layout.PHASH_BITS)

    def test_pick_drops_a_composition_copy_and_a_burst_copy_the_cosine_line_lets_through(self):
        # Photos 1 and 2 have a cosine of 0.94 to photo 0: under the 0.95 line, over BURST_COS. Photo 1 also has
        # photo 0's composition and is 7 s later; photo 2 is 20 min later and laid out differently.
        full, a = (1 << 63) - 1, int("10" * 31 + "1", 2)
        photos = [Photo(f"u/{i}", "u", datetime(2024, 5, 1, 22) + timedelta(seconds=s),
                        vector=np.array(v) / np.linalg.norm(v), phash=h)
                  for i, (v, h, s) in enumerate((([1, 0, 0, 0], a, 0), ([0.94, 0.34, 0, 0], a, 7),
                                                 ([0.94, 0, 0.34, 0], a ^ full, 1200),
                                                 ([0, 0, 0, 1], full - (1 << 31), 3600)))]

        def picks(**lines):
            return select.pick(photos, [1.0, 0.9, 0.5, 0.4], count=4, max_cos=0.95, **lines)

        self.assertEqual(picks(), [0, 1, 2, 3])
        self.assertEqual(picks(phash_bits=layout.PHASH_BITS), [0, 2, 3])
        self.assertEqual(picks(burst=(select.BURST_SECONDS, select.BURST_COS)), [0, 2, 3])
        for p in photos:  # photos without a hash are never copies by it
            p.phash = None
        self.assertEqual(picks(phash_bits=layout.PHASH_BITS), [0, 1, 2, 3])

    def test_the_command_hashes_a_picture_and_skips_a_missing_and_an_unreadable_one(self):
        with tempfile.TemporaryDirectory() as base, contextlib.redirect_stdout(io.StringIO()):
            folder, table, out = (os.path.join(base, *parts)
                                  for parts in (("teamlib", "P1"), ("signals.csv",), ("phash.json",)))
            os.makedirs(folder)
            scene().save(os.path.join(folder, "a.jpg"), quality=95)
            with open(os.path.join(folder, "a.jpg"), "rb") as file, open(os.path.join(folder, "bad.jpg"), "wb") as cut:
                cut.write(file.read(20))
            keys = ["teamlib:P1/a.jpg", "teamlib:P1/bad.jpg", "teamlib:P1/gone.jpg"]
            with open(table, "w", encoding="utf-8") as file:
                file.write("key,library\n" + "".join(f"{key},P1\n" for key in keys))
            with mock.patch("sys.argv", ["memories_layout", "--signals", table, "--out", out]), \
                    mock.patch.object(layout.datasets, "ROOT", base):
                layout.main()
            with open(out, encoding="utf-8") as file:
                found = json.load(file)
            with memories_data.PhotoFiles(base) as files:
                self.assertEqual(layout.hash_keys(keys, files, {}), (1, 1))
        self.assertEqual(list(found), keys[:1])
        self.assertLessEqual(distance(int(found[keys[0]], 16), layout.phash(scene())), 2)


if __name__ == "__main__":
    unittest.main()
