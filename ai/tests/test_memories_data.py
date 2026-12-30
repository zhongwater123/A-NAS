"""Reading every set of the album-memories experiment by key, on synthetic folders, and embedding them."""

import contextlib
import io
import os
import sys
import tempfile
import types
import unittest
import zipfile
from datetime import datetime
from unittest import mock

try:
    import numpy as np
    from PIL import Image
except ImportError:  # make ai-test runs on the standard library; the evaluation needs these
    raise unittest.SkipTest("the evaluation needs NumPy and Pillow") from None

import eval as eval_package
from eval import memories_data as data


def jpeg(size=(8, 6), orientation=None, mode="RGB", form="JPEG"):
    exif = Image.Exif()
    if orientation:
        exif[0x0112] = orientation
    out = io.BytesIO()
    Image.new(mode, size, "gray").save(out, format=form, exif=exif)
    return out.getvalue()


class DataTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.base = folder.name

    def write(self, path, content=b""):
        path = os.path.join(self.base, *path.split("/"))
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "wb") as file:
            file.write(content)

    def camroll(self):
        folder = f"{data.CAMROLL}/123_N01"
        self.write(f"{folder}/metadata.csv",
                   b"image,datetaken\n111.jpg,2007-07-14 09:47:40.0\n222.png,2007-07-14 09:48:02\n"
                                             b"333.jpg,0000-00-00 00:00:00\n444.jpg,\n")
        with zipfile.ZipFile(os.path.join(self.base, folder, "images.zip"), "w") as archive:
            for name in ("111", "222"):
                archive.writestr(f"images/{name}.jpg", name)

    def test_camroll_photos_are_keyed_by_user_and_photo_id(self):
        self.camroll()
        self.write("camroll-yfcc20/no-metadata/a.jpg")
        found = data.photos(self.base, {"camroll:123_N01/111": "vector"})
        self.assertEqual([(p.key, p.library, p.taken_at, p.media_type, p.vector) for p in found], [
            ("camroll:123_N01/111", "123_N01", datetime(2007, 7, 14, 9, 47, 40), "image/jpeg", "vector"),
            ("camroll:123_N01/222", "123_N01", datetime(2007, 7, 14, 9, 48, 2), "image/png", None),
            ("camroll:123_N01/333", "123_N01", None, "image/jpeg", None),  # Flickr's zeros: no capture time (D2)
            ("camroll:123_N01/444", "123_N01", None, "image/jpeg", None)])
        self.assertEqual(data.split_key(found[0].key), ("123_N01", "111"))

    def test_reads_every_set_by_key(self):
        self.camroll()
        self.write("teamlib/P1/旅行/a.jpg", b"teamlib")
        self.write("photobench/raw/album1/IMG_1.JPG", b"photobench")
        self.write("cufed-albumbench/images/0_7/42.png", b"cufed")
        with data.PhotoFiles(self.base) as files:
            for key, content in (("camroll:123_N01/111", b"111"), ("teamlib:P1/旅行/a.jpg", b"teamlib"),
                                 ("photobench:album1/IMG_1.JPG", b"photobench"), ("cufed:0_7/42", b"cufed")):
                self.assertEqual(files.read(key), content)
            for key, error in (("camroll:123_N01/999", KeyError), ("teamlib:P1/b.jpg", FileNotFoundError),
                               ("other:x/y", KeyError)):
                with self.assertRaises(error):
                    files.read(key)
        # A user's zip that was unpacked (into images/images/) and removed reads the same.
        packed = os.path.join(self.base, data.CAMROLL, "123_N01", "images.zip")
        with zipfile.ZipFile(packed) as archive:
            archive.extractall(os.path.join(os.path.dirname(packed), "images"))
        os.remove(packed)
        with data.Archive("123_N01", self.base) as archive:
            self.assertEqual({name: archive.read(name) for name in archive.names}, {"111": b"111", "222": b"222"})

    def test_vectors_and_jobs_are_found_by_set(self):
        for name, vectors in (("camroll-0of2", {"b": [0.0], "a": [1.0]}), ("camroll-1of2", {"c": [2.0]}),
                              ("queries", {"q": [3.0]})):
            data.save_npz(os.path.join(self.base, name + ".npz"), {key: np.array(v) for key, v in vectors.items()})
        self.assertEqual({key: v.tolist() for key, v in data.cached_vectors(self.base, "camroll").items()},
                         {"a": [1.0], "b": [0.0], "c": [2.0]})
        self.assertEqual(data.load_npz(os.path.join(self.base, "missing.npz")), {})
        self.write("cufed-albumbench/images/0_10863444@N00/3136933750.jpg")
        for name in ("2019-01-03 160541.jpg", "IMG_8312.JPG", "IMG_1.jpg.part"):
            self.write(f"photobench/raw/album3/{name}")
        self.assertEqual([key for key, _path in data.cufed_jobs(self.base)], ["cufed:0_10863444@N00/3136933750"])
        self.assertEqual([key for key, _path in data.photobench_jobs(self.base)],
                         ["photobench:album3/2019-01-03 160541.jpg", "photobench:album3/IMG_8312.JPG"])
        shards = [[k for k in range(50) if data.in_shard(f"k{k}", (i, 3))] for i in range(3)]
        self.assertTrue(all(shards))
        self.assertEqual(sorted(k for shard in shards for k in shard), list(range(50)))

    def test_a_thumbnail_is_upright_rgb_and_no_larger_than_its_edge(self):
        for picture, size in ((jpeg((40, 20), orientation=6), (5, 10)),  # stored lying down, shown standing
                              (jpeg((8, 6), mode="L", form="PNG"), (8, 6))):  # never enlarged
            with Image.open(io.BytesIO(data.thumbnail(picture, 10))) as image:
                self.assertEqual((image.format, image.mode, image.size), ("JPEG", "RGB", size))
        self.write("teamlib/P1/a.jpg", jpeg())
        found = data.thumbnails({"teamlib:P1/a.jpg", "teamlib:P1/not-there.jpg"}, 10, self.base)
        self.assertEqual(list(found), ["teamlib:P1/a.jpg"])
        self.assertTrue(found["teamlib:P1/a.jpg"].startswith("data:image/jpeg;base64,"))

    def test_embed_skips_a_picture_pillow_cannot_open_saves_the_rest_and_resumes(self):
        """A cut JPEG used to stop embed with UnidentifiedImageError before any vector was saved."""
        self.write("cufed-albumbench/images/0_7/1.jpg", jpeg())
        self.write("cufed-albumbench/images/0_7/2.jpg", jpeg()[:20])  # cut inside the header
        provider = mock.Mock(model="fake")
        provider.embed_image.return_value, provider.embed_query.return_value = [1.0, 0.0], [0.0, 1.0]
        providers = types.SimpleNamespace(MediaPipeProvider=mock.Mock(return_value=provider),
                                          InvalidInput=type("InvalidInput", (Exception,), {}))
        embedding = types.SimpleNamespace(MANIFEST=None, render=lambda image, edge: b"thumb")
        with mock.patch.dict(sys.modules,
                             {"anas_ai": types.SimpleNamespace(providers=providers), "eval.embed": embedding}), \
                mock.patch.object(eval_package, "embed", embedding, create=True), \
                contextlib.redirect_stdout(io.StringIO()):
            for _ in range(2):  # the second run finds everything there
                data.embed("model", base=self.base, sets=("cufed",), weight_cache=os.path.join(self.base, "w"))
        cache = data.cache_dir("fake", 512, self.base)
        self.assertEqual(sorted(data.cached_vectors(cache, "cufed")), ["cufed:0_7/1"])
        self.assertEqual(provider.embed_image.call_count, 1)
        self.assertEqual(provider.embed_query.call_count,
                         len(data.load_npz(os.path.join(cache, data.QUERY_CACHE_NAME))))


if __name__ == "__main__":
    unittest.main()
