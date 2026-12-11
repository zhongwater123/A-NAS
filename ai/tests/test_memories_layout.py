import unittest
from datetime import datetime, timedelta

try:
    import numpy as np
    from PIL import Image
except ImportError:  # make ai-test runs on the standard library; the evaluation needs these
    raise unittest.SkipTest("the evaluation needs NumPy and Pillow") from None

from eval import memories_layout as layout, memories_select as select
from eval.memories_types import Photo


def scene(shift=0, flip=False, seed=0):
    """A 128 x 96 picture: a bright block on a gradient, moved `shift` pixels, or mirrored."""
    rng = np.random.default_rng(seed)
    a = np.tile(np.linspace(40, 200, 128), (96, 1))
    a[20:60, 30 + shift:70 + shift] = 250
    a += rng.normal(0, 3, a.shape)
    if flip:
        a = a[:, ::-1]
    return Image.fromarray(np.clip(a, 0, 255).astype(np.uint8)).convert("RGB")


class PhashTest(unittest.TestCase):
    def test_same_composition_is_close_and_a_different_one_is_not(self):
        base = layout.phash(scene())
        self.assertLessEqual(layout.distance(base, layout.phash(scene(shift=2, seed=1))), layout.PHASH_BITS)
        self.assertGreater(layout.distance(base, layout.phash(scene(flip=True))), layout.PHASH_BITS)
        self.assertLess(base, 1 << layout.BITS)

    def test_dct_matrix_is_orthonormal(self):
        m = layout.dct_matrix(8)
        self.assertTrue(np.allclose(m @ m.T, np.eye(8)))


A = int("10" * 31 + "1", 2)  # 63 bits; the other hashes differ from it and each other in 31+ bits
FULL = (1 << 63) - 1


class CompositionLineTest(unittest.TestCase):
    def test_pick_drops_a_composition_copy_the_cosine_line_lets_through(self):
        when = datetime(2024, 5, 1, 10)
        vectors = np.eye(4)
        vectors[1] = [0.94, 0.34, 0, 0]  # cosine 0.94 to photo 0: under the 0.95 line
        photos = [Photo(f"u/{i}", "u", when + timedelta(minutes=i), vector=v / np.linalg.norm(v), phash=h)
                  for i, (v, h) in enumerate(zip(vectors, (A, A, A ^ FULL, FULL - (1 << 31)), strict=False))]
        scores = [1.0, 0.9, 0.5, 0.4]
        self.assertEqual(select.pick(photos, scores, count=4, max_cos=0.95), [0, 1, 2, 3])
        self.assertEqual(select.pick(photos, scores, count=4, max_cos=0.95, phash_bits=layout.PHASH_BITS), [0, 2, 3])
        # photos without a hash are never copies by it
        for p in photos:
            p.phash = None
        self.assertEqual(select.pick(photos, scores, count=4, max_cos=0.95, phash_bits=layout.PHASH_BITS),
                         [0, 1, 2, 3])


class BurstLineTest(unittest.TestCase):
    def test_pick_drops_a_burst_copy_and_keeps_the_same_look_minutes_apart(self):
        when = datetime(2024, 5, 1, 22)
        vectors = np.eye(4)
        vectors[1] = [0.94, 0.34, 0, 0]  # cosine 0.94 to photo 0: under 0.95, over BURST_COS
        vectors[2] = [0.94, 0, 0.34, 0]  # as close to photo 0, but taken 20 min later
        gaps = (0, 7, 1200, 3600)  # seconds after the first photo
        photos = [Photo(f"u/{i}", "u", when + timedelta(seconds=s), vector=v / np.linalg.norm(v))
                  for i, (v, s) in enumerate(zip(vectors, gaps, strict=True))]
        scores = [1.0, 0.9, 0.5, 0.4]
        burst = (select.BURST_SECONDS, select.BURST_COS)
        self.assertEqual(select.pick(photos, scores, count=4, max_cos=0.95), [0, 1, 2, 3])
        self.assertEqual(select.pick(photos, scores, count=4, max_cos=0.95, burst=burst), [0, 2, 3])


class CommandTest(unittest.TestCase):
    """The pHash command runs on this layer's own modules (the reader is memories_data.PhotoFiles)."""

    def test_help_runs(self):
        import contextlib
        import io
        from unittest import mock

        with mock.patch("sys.argv", ["memories_layout", "--help"]), contextlib.redirect_stdout(io.StringIO()), \
                self.assertRaises(SystemExit) as stop:
            layout.main()
        self.assertEqual(stop.exception.code, 0)

    def test_hashes_a_picture_and_skips_a_missing_and_an_unreadable_one(self):
        import contextlib
        import io
        import json
        import os
        import tempfile
        from unittest import mock

        from eval import memories_data

        base = tempfile.mkdtemp()
        folder = os.path.join(base, "teamlib", "P1")
        os.makedirs(folder)
        picture = io.BytesIO()
        scene().save(picture, format="JPEG", quality=95)
        with open(os.path.join(folder, "a.jpg"), "wb") as file:
            file.write(picture.getvalue())
        with open(os.path.join(folder, "bad.jpg"), "wb") as file:
            file.write(picture.getvalue()[:20])
        keys = ["teamlib:P1/a.jpg", "teamlib:P1/bad.jpg", "teamlib:P1/gone.jpg"]
        out = os.path.join(base, "phash.json")
        with memories_data.PhotoFiles(base) as files, contextlib.redirect_stdout(io.StringIO()):
            found = {}
            self.assertEqual(layout.hash_keys(keys, files, found), (1, 1))
        self.assertEqual(list(found), ["teamlib:P1/a.jpg"])
        self.assertLessEqual(layout.distance(int(found["teamlib:P1/a.jpg"], 16), layout.phash(scene())), 2)
        # The command end to end: a signal table with these keys, the hashes written to --out.
        table = os.path.join(base, "signals.csv")
        with open(table, "w", encoding="utf-8") as file:
            file.write("key,library\n" + "".join(f"{k},P1\n" for k in keys))
        argv = ["memories_layout", "--signals", table, "--out", out]
        with mock.patch("sys.argv", argv), mock.patch.object(layout.datasets, "ROOT", base), \
                contextlib.redirect_stdout(io.StringIO()):
            layout.main()
        with open(out, encoding="utf-8") as file:
            self.assertEqual(json.load(file), found)


if __name__ == "__main__":
    unittest.main()
