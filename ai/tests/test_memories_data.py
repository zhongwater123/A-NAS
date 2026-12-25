"""camroll reading for the album-memories experiment, on a synthetic folder."""

import functools
import io
import operator
import os
import tempfile
import unittest
import zipfile
from datetime import datetime

try:
    import numpy as np
    from PIL import Image
except ImportError:  # make ai-test runs on the standard library; the evaluation needs these
    raise unittest.SkipTest("the evaluation needs NumPy and Pillow") from None

from eval import memories_data as data


def jpeg(size=(8, 6), orientation=None, mode="RGB", form="JPEG"):
    exif = Image.Exif()
    if orientation:
        exif[0x0112] = orientation
    out = io.BytesIO()
    Image.new(mode, size, "gray").save(out, format=form, exif=exif)
    return out.getvalue()


class CamrollTest(unittest.TestCase):
    def setUp(self):
        self.base = tempfile.mkdtemp()
        user = os.path.join(self.base, data.CAMROLL, "123_N01")
        os.makedirs(user)
        with open(os.path.join(user, "metadata.csv"), "w", encoding="utf-8") as file:
            file.write("image,datetaken\n111.jpg,2007-07-14 09:47:40.0\n222.jpg,2007-07-14 09:48:02\n"
                       "333.jpg,0000-00-00 00:00:00\n444.jpg,\n")
        with zipfile.ZipFile(os.path.join(user, "images.zip"), "w") as archive:
            for name in ("111", "222", "333"):
                archive.writestr(f"images/{name}.jpg", jpeg())
        os.makedirs(os.path.join(self.base, data.CAMROLL, "empty"))

    def test_photos_are_keyed_by_user_and_photo_id(self):
        vectors = {"camroll:123_N01/111": np.ones(4, dtype=np.float32)}
        found = data.photos(self.base, vectors)
        self.assertEqual([p.key for p in found], [f"camroll:123_N01/{i}" for i in ("111", "222", "333", "444")])
        self.assertEqual({p.library for p in found}, {"123_N01"})
        self.assertEqual(found[0].taken_at, datetime(2007, 7, 14, 9, 47, 40))
        self.assertEqual(found[1].taken_at, datetime(2007, 7, 14, 9, 48, 2))
        self.assertIsNone(found[2].taken_at)  # Flickr's zeros: no capture time (D2)
        self.assertIsNone(found[3].taken_at)
        self.assertIsNotNone(found[0].vector)
        self.assertIsNone(found[1].vector)
        self.assertEqual(data.split_key(found[0].key), ("123_N01", "111"))

    def test_folders_without_metadata_are_not_users(self):
        self.assertEqual(data.users(self.base), ["123_N01"])

    def test_reads_an_unpacked_folder_when_the_zip_is_gone(self):
        user = os.path.join(self.base, data.CAMROLL, "123_N01")
        with zipfile.ZipFile(os.path.join(user, "images.zip")) as archive:
            archive.extractall(os.path.join(user, "images"))  # leaves images/images/111.jpg
        os.remove(os.path.join(user, "images.zip"))
        with data.Archive("123_N01", self.base) as archive:
            self.assertEqual(sorted(archive.names), ["111", "222", "333"])
            self.assertEqual(archive.read("111"), jpeg())

    def test_shards_merge_and_cufed_keys(self):
        directory = os.path.join(self.base, "cache")
        os.makedirs(directory)
        data.save_npz(os.path.join(directory, "camroll-0of2.npz"), {"a": np.zeros(2, dtype=np.float32)})
        data.save_npz(os.path.join(directory, "camroll-1of2.npz"), {"b": np.ones(2, dtype=np.float32)})
        data.save_npz(os.path.join(directory, "queries.npz"), {"q": np.ones(2, dtype=np.float32)})
        self.assertEqual(sorted(data.cached_vectors(directory, "camroll")), ["a", "b"])
        album = os.path.join(self.base, data.CUFED, "images", "0_10863444@N00")
        os.makedirs(album)
        open(os.path.join(album, "3136933750.jpg"), "wb").close()
        self.assertEqual([key for key, _path in data.cufed_jobs(self.base)], ["cufed:0_10863444@N00/3136933750"])
        bench = os.path.join(self.base, "photobench", "raw", "album3")
        os.makedirs(bench)
        for name in ("2019-01-03 160541.jpg", "IMG_8312.JPG", "IMG_1.jpg.part"):
            open(os.path.join(bench, name), "wb").close()
        self.assertEqual([key for key, _path in data.photobench_jobs(self.base)],
                         ["photobench:album3/2019-01-03 160541.jpg", "photobench:album3/IMG_8312.JPG"])
        keys = [f"k{i}" for i in range(50)]
        parts = [[k for k in keys if data.in_shard(k, (i, 3))] for i in range(3)]
        self.assertEqual(sorted(functools.reduce(operator.iadd, parts, [])), sorted(keys))

    def test_npz_round_trip(self):
        path = os.path.join(self.base, "v.npz")
        data.save_npz(path, {"b": np.zeros(3, dtype=np.float32), "a": np.ones(3, dtype=np.float32)})
        loaded = data.load_npz(path)
        self.assertEqual(sorted(loaded), ["a", "b"])
        self.assertEqual(data.load_npz(os.path.join(self.base, "missing.npz")), {})


class ThumbnailTest(unittest.TestCase):
    def test_a_thumbnail_is_upright_rgb_and_no_larger_than_its_edge(self):
        turned = jpeg((40, 20), orientation=6)  # stored lying down, shown standing
        with Image.open(io.BytesIO(data.thumbnail(turned, 10))) as image:
            self.assertEqual((image.format, image.mode, image.size), ("JPEG", "RGB", (5, 10)))
        with Image.open(io.BytesIO(data.thumbnail(jpeg((8, 6), mode="L", form="PNG"), 10))) as image:
            self.assertEqual((image.mode, image.size), ("RGB", (8, 6)))  # never enlarged

    def test_thumbnails_leave_out_a_photo_that_is_not_there(self):
        base = tempfile.mkdtemp()
        os.makedirs(os.path.join(base, "teamlib", "P1"))
        with open(os.path.join(base, "teamlib", "P1", "a.jpg"), "wb") as file:
            file.write(jpeg())
        found = data.thumbnails({"teamlib:P1/a.jpg", "teamlib:P1/b.jpg"}, 10, base)
        self.assertEqual(list(found), ["teamlib:P1/a.jpg"])
        self.assertTrue(found["teamlib:P1/a.jpg"].startswith("data:image/jpeg;base64,"))


class PhotoFilesTest(unittest.TestCase):
    def test_reads_every_set_by_key(self):
        base = tempfile.mkdtemp()
        user = os.path.join(base, data.CAMROLL, "123_N01")
        os.makedirs(user)
        with zipfile.ZipFile(os.path.join(user, "images.zip"), "w") as archive:
            archive.writestr("images/111.jpg", b"camroll")
        for folder, name, body in ((("teamlib", "P1", "旅行"), "a.jpg", b"teamlib"),
                                   (("photobench", "raw", "album1"), "IMG_1.JPG", b"photobench"),
                                   ((data.CUFED, "images", "0_7"), "42.png", b"cufed")):
            os.makedirs(os.path.join(base, *folder))
            with open(os.path.join(base, *folder, name), "wb") as file:
                file.write(body)
        with data.PhotoFiles(base) as files:
            self.assertEqual(files.read("camroll:123_N01/111"), b"camroll")
            self.assertEqual(files.read("teamlib:P1/旅行/a.jpg"), b"teamlib")
            self.assertEqual(files.read("photobench:album1/IMG_1.JPG"), b"photobench")
            self.assertEqual(files.read("cufed:0_7/42"), b"cufed")
            with self.assertRaises(KeyError):
                files.read("camroll:123_N01/999")
            with self.assertRaises(FileNotFoundError):
                files.read("teamlib:P1/b.jpg")
            with self.assertRaises(KeyError):
                files.read("other:x/y")


class EmbedTest(unittest.TestCase):
    def test_a_picture_pillow_cannot_open_is_skipped_and_the_rest_saved(self):
        """A cut JPEG used to stop embed with UnidentifiedImageError before any vector was saved."""
        import sys
        import types
        from unittest import mock

        import eval as eval_package

        base = tempfile.mkdtemp()
        folder = os.path.join(base, data.CUFED, "images", "0_7")
        os.makedirs(folder)
        with open(os.path.join(folder, "1.jpg"), "wb") as file:
            file.write(jpeg())
        with open(os.path.join(folder, "2.jpg"), "wb") as file:
            file.write(jpeg()[:20])  # cut inside the header: Pillow cannot identify it

        class InvalidInput(Exception):
            pass

        class Provider:
            model = "fake"

            def __init__(self, *_args, **_kwargs):
                pass

            def embed_image(self, _data):
                return [1.0, 0.0]

            def embed_query(self, _text):
                return [0.0, 1.0]

            def close(self):
                pass

        providers = types.SimpleNamespace(MediaPipeProvider=Provider, InvalidInput=InvalidInput)
        embedding = types.SimpleNamespace(MANIFEST=None, render=lambda image, edge: b"thumb")
        package = types.ModuleType("anas_ai")
        package.providers = providers
        with mock.patch.dict(sys.modules, {"anas_ai": package, "anas_ai.providers": providers,
                                           "eval.embed": embedding}), \
                mock.patch.object(eval_package, "embed", embedding, create=True):
            data.embed("model", base=base, sets=("cufed",), weight_cache=os.path.join(base, "w"))
        vectors = data.cached_vectors(data.cache_dir("fake", 512, base), "cufed")
        self.assertEqual(sorted(vectors), ["cufed:0_7/1"])


if __name__ == "__main__":
    unittest.main()
