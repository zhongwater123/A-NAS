"""camroll-yfcc20 as family libraries for the album-memories experiment (development only).

Stage 0 of the offline experiment ("细化计划", 离线实验范围): Hugging Face
thaoshibe/camroll-yfcc20 holds the real photo streams of 20 YFCC100M users,
500-1,000 photos each, CC BY-NC-SA 4.0. It stays under $ANAS_DATASETS on the
development machine:

    camroll-yfcc20/<user>/images.zip      photos named <Flickr photo ID>.jpg
    camroll-yfcc20/<user>/metadata.csv    image,datetaken (local time, no zone)
    camroll-yfcc20/<user>/album_data.json events and personal questions

Each user is one library. A photo's key is "camroll:<user>/<photo ID>"; its
capture time is datetaken, a wall clock without a time zone, as the photo
service reads a capture time recorded without an offset (internal/photos/metadata.go).

Vectors come from the same thumbnail and model as the photo service's
(eval.embed: 512 px, EmbeddingGemma 2, 70 vision tokens) and are cached in
cache/<model ID>-e512/camroll[-<i>of<n>].npz in eval.embed's format; CUFED-AlbumBench's
images (keys cufed:<album>/<photo ID>) go to cufed[-<i>of<n>].npz, and PhotoBench's
extracted photos (photobench/raw/<album>/<file>, keys photobench:<album>/<file>) to
photobench[-<i>of<n>].npz when asked for (--sets photobench), and the team library's
stills (teamlib/P<n>/, keys teamlib:P<n>/<path>) to teamlib[-<i>of<n>].npz (--sets teamlib). The queries the
signals compare against (memories_signals.queries) are embedded once into
queries.npz, the way the Worker encodes a search query.

    python -m eval.memories_data embed --model /models/embeddinggemma-2-740m.litertlm

`embed` runs in the evaluation image, where MediaPipe is installed.
"""

import argparse
import base64
import csv
import hashlib
import io
import json
import os
import re
import time
import zipfile
from datetime import datetime

import numpy as np
from PIL import Image, ImageOps

from eval import datasets
from eval.memories_types import Photo

CAMROLL = "camroll-yfcc20"
QUERY_CACHE_NAME = "queries.npz"
CUFED = "cufed-albumbench"
SETS = ("camroll", "cufed")
# YFCC writes "2007-07-14 09:47:40.0"; a few rows carry no fraction.
TIME_FORMATS = ("%Y-%m-%d %H:%M:%S.%f", "%Y-%m-%d %H:%M:%S")
# Flickr fills an unknown capture time with the upload time or with zeros;
# a year before cameras recorded EXIF dates is taken as unknown.
EARLIEST_YEAR = 1990


def root(base=None):
    return os.path.join(base or datasets.ROOT, CAMROLL)


def users(base=None):
    """The user folders that hold a metadata.csv, sorted."""
    top = root(base)
    if not os.path.isdir(top):
        return []
    return sorted(name for name in os.listdir(top) if os.path.isfile(os.path.join(top, name, "metadata.csv")))


def parse_time(value):
    """datetaken as a naive local datetime, or None when it is missing or not a real date."""
    value = (value or "").strip()
    for layout in TIME_FORMATS:
        try:
            when = datetime.strptime(value, layout)
        except ValueError:
            continue
        return when if when.year >= EARLIEST_YEAR else None
    return None


MEDIA_TYPES = {".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png"}  # camroll has these


def read_metadata(path):
    """[(photo ID, capture time or None)] in file order."""
    return [(photo_id, taken_at) for photo_id, taken_at, _type in read_metadata_types(path)]


def read_metadata_types(path):
    """[(photo ID, capture time or None, media type or None)] in file order: the photo ID,
    and with it camroll's keys, has no file extension."""
    rows = []
    with open(path, encoding="utf-8", newline="") as file:
        for row in csv.DictReader(file):
            image = (row.get("image") or "").strip()
            if not image:
                continue
            photo_id, extension = os.path.splitext(image)
            rows.append((photo_id, parse_time(row.get("datetaken")), MEDIA_TYPES.get(extension.lower())))
    return rows


def key_of(user, photo_id):
    return f"camroll:{user}/{photo_id}"


def split_key(key):
    """(user, photo ID) of a camroll key."""
    user, photo_id = key.removeprefix("camroll:").split("/", 1)
    return user, photo_id


def photos(base=None, vectors=None):
    """Every camroll photo as a Photo: library = user, vector from `vectors` when given."""
    found = []
    for user in users(base):
        for photo_id, taken_at, kind in read_metadata_types(os.path.join(root(base), user, "metadata.csv")):
            key = key_of(user, photo_id)
            vector = None if vectors is None else vectors.get(key)
            found.append(Photo(key=key, library=user, taken_at=taken_at, vector=vector, media_type=kind))
    return found


class Archive:
    """Reads a user's photos out of images.zip, or out of the images folder it was
    unpacked into (searched at any depth) when the zip is gone."""

    def __init__(self, user, base=None):
        folder = os.path.join(root(base), user)
        packed = os.path.join(folder, "images.zip")
        self.zip = None
        if os.path.isfile(packed):
            self.zip = zipfile.ZipFile(packed)
            self.names = {os.path.splitext(os.path.basename(name))[0]: name
                          for name in self.zip.namelist() if not name.endswith("/")}
        else:
            self.names = {}
            for directory, _dirs, files in os.walk(os.path.join(folder, "images")):
                for name in files:
                    self.names.setdefault(os.path.splitext(name)[0], os.path.join(directory, name))

    def read(self, photo_id):
        if self.zip is not None:
            return self.zip.read(self.names[photo_id])
        with open(self.names[photo_id], "rb") as file:
            return file.read()

    def close(self):
        if self.zip is not None:
            self.zip.close()

    def __enter__(self):
        return self

    def __exit__(self, *_exc):
        self.close()


class PhotoFiles:
    """Photo bytes by key, from every set the experiment reads: camroll:<user>/<photo ID>
    from the user's images.zip (Archive), teamlib:P<n>/<path> from teamlib/P<n>/<path>,
    photobench:<album>/<file> from photobench/raw/<album>/<file> and
    cufed:<album>/<photo ID> from CUFED-AlbumBench's images (.jpg, .jpeg or .png).
    read() raises FileNotFoundError or KeyError for a photo that is not there and
    KeyError for a key of another set."""

    def __init__(self, base=None):
        self.base = base
        self.archives = {}

    def read(self, key):
        source, rest = key.split(":", 1)
        library, path = rest.split("/", 1)
        top = self.base or datasets.ROOT
        if source == "camroll":
            if library not in self.archives:
                self.archives[library] = Archive(library, self.base)
            return self.archives[library].read(path)
        if source == "teamlib":
            file_path = os.path.join(top, "teamlib", library, *path.split("/"))
        elif source == "photobench":
            file_path = os.path.join(top, "photobench", "raw", library, *path.split("/"))
        elif source == "cufed":
            folder = os.path.join(top, CUFED, "images", library)
            file_path = next((os.path.join(folder, path + ext) for ext in (".jpg", ".jpeg", ".png")
                              if os.path.isfile(os.path.join(folder, path + ext))), os.path.join(folder, path + ".jpg"))
        else:
            raise KeyError(f"no photo files for {source!r} keys")
        with open(file_path, "rb") as file:
            return file.read()

    def close(self):
        for archive in self.archives.values():
            archive.close()
        self.archives = {}

    def __enter__(self):
        return self

    def __exit__(self, *_exc):
        self.close()


def thumbnail(data, edge, quality=80):
    """An encoded picture as JPEG bytes: upright, RGB, its long edge at most `edge`."""
    with Image.open(io.BytesIO(data)) as opened:
        image = ImageOps.exif_transpose(opened).convert("RGB")
    image.thumbnail((edge, edge), Image.Resampling.LANCZOS)
    out = io.BytesIO()
    image.save(out, format="JPEG", quality=quality)
    return out.getvalue()


def data_uri(jpeg):
    return "data:image/jpeg;base64," + base64.b64encode(jpeg).decode("ascii")


def thumbnails(keys, edge, base=None):
    """{key: data URI of a thumbnail}, so that a page is one file that opens anywhere;
    a photo that is not there gets none."""
    found = {}
    with PhotoFiles(base) as files:
        for key in sorted(keys):
            try:
                data = files.read(key)
            except (FileNotFoundError, KeyError):
                continue
            found[key] = data_uri(thumbnail(data, edge))
    return found


def load_npz(path):
    """Vectors by key from an eval.embed-style .npz (keys, vectors); {} when absent."""
    if not os.path.exists(path):
        return {}
    with np.load(path) as data:
        return dict(zip(data["keys"].tolist(), data["vectors"], strict=True))


def save_npz(path, vectors):
    keys = sorted(vectors)
    partial = path + ".partial.npz"
    np.savez(partial, keys=np.array(keys), vectors=np.stack([vectors[key] for key in keys]))
    os.replace(partial, path)


def cache_dir(model_id, edge=512, base=None):
    return os.path.join(base or datasets.ROOT, "cache", f"{model_id}-e{edge}")


def cache_files(directory, name):
    """The cache files of one set: <name>.npz and its shards <name>-<i>of<n>.npz."""
    pattern = re.compile(rf"^{re.escape(name)}(-\d+of\d+)?\.npz$")
    if not os.path.isdir(directory):
        return []
    return [os.path.join(directory, f) for f in sorted(os.listdir(directory)) if pattern.match(f)]


def cached_vectors(directory, name="camroll"):
    """Every vector of one set (camroll or cufed), shards merged."""
    vectors = {}
    for path in cache_files(directory, name):
        vectors.update(load_npz(path))
    return vectors


def cufed_jobs(base=None):
    """(key, path) of CUFED-AlbumBench's images: key cufed:<album>/<photo ID>,
    image_importance.json's "<album>/<photo ID>" with the prefix."""
    top = os.path.join(base or datasets.ROOT, CUFED, "images")
    jobs = []
    for album in sorted(os.listdir(top)) if os.path.isdir(top) else []:
        folder = os.path.join(top, album)
        jobs += [(f"cufed:{album}/{os.path.splitext(name)[0]}", os.path.join(folder, name))
                 for name in sorted(os.listdir(folder))]
    return jobs


def photobench_jobs(base=None):
    """(key, path) of PhotoBench's extracted photos: key photobench:<album>/<file name>,
    as metadata.json and memories_signals.photobench_photos name them."""
    top = os.path.join(base or datasets.ROOT, "photobench", "raw")
    jobs = []
    for album in sorted(os.listdir(top)) if os.path.isdir(top) else []:
        folder = os.path.join(top, album)
        jobs += [(f"photobench:{album}/{name}", os.path.join(folder, name))
                 for name in sorted(os.listdir(folder)) if not name.endswith(".part")]
    return jobs


# The team library (teamlib/P<n>/, memories_teamlib_fetch's export): one person per
# library, keys teamlib:P<n>/<path in the export>. Videos are kept but not embedded;
# an Android motion photo is a JPEG and embeds as one.
TEAMLIB_STILLS = frozenset({"photo", "live_photo", "motion_photo"})


def teamlib_excluded(base=None):
    """{person: reason} from teamlib/excluded.json: exported libraries left out of the
    experiment (e.g. a personal space holding screenshots, not an album)."""
    path = os.path.join(base or datasets.ROOT, "teamlib", "excluded.json")
    if not os.path.isfile(path):
        return {}
    with open(path, encoding="utf-8") as file:
        return json.load(file)


def teamlib_rows(base=None):
    """(person, manifest row) of every file the team library's export lists, except excluded people."""
    top = os.path.join(base or datasets.ROOT, "teamlib")
    excluded = teamlib_excluded(base)
    for person in sorted(os.listdir(top)) if os.path.isdir(top) else []:
        manifest = os.path.join(top, person, "manifest.csv")
        if not re.fullmatch(r"P\d+", person) or not os.path.isfile(manifest) or person in excluded:
            continue
        with open(manifest, encoding="utf-8", newline="") as file:
            for row in csv.DictReader(file):
                yield person, row


def teamlib_jobs(base=None):
    """(key, path) of the team library's stills."""
    top = os.path.join(base or datasets.ROOT, "teamlib")
    return [(f"teamlib:{person}/{row['relpath']}", os.path.join(top, person, *row["relpath"].split("/")))
            for person, row in teamlib_rows(base) if row["kind"] in TEAMLIB_STILLS]


FILE_SETS = {"cufed": cufed_jobs, "photobench": photobench_jobs, "teamlib": teamlib_jobs}  # sets read from loose files


def in_shard(key, shard):
    index, count = shard
    return int(hashlib.sha256(key.encode()).hexdigest()[:8], 16) % count == index


def embed(model, tokens=70, edge=512, base=None, sets=SETS, shard=(0, 1), weight_cache=None):
    """Embeds the photos of the sets through the photo service's thumbnail and,
    in shard 0, the signals' queries as search queries; resumes from the cache.
    Shards (I of N) split the photos by a hash of the key, each into its own file."""
    # MediaPipe and eval.embed (which imports the Unix-only resource module) are
    # only in the evaluation image, so they are imported here, not at the top.
    from anas_ai import providers
    from eval import embed as embedding
    from eval.memories_signals import queries as signal_queries

    # The runtime writes its repacked weights here; it must exist, and a local
    # disk loads faster (eval.embed's --weight-cache).
    weight_cache = weight_cache or os.path.join(base or datasets.ROOT, "cache", "xnnpack")
    os.makedirs(weight_cache, exist_ok=True)
    provider = providers.MediaPipeProvider(model, embedding.MANIFEST, vision_tokens=tokens, cache_dir=weight_cache)
    directory = cache_dir(provider.model, edge, base)
    os.makedirs(directory, exist_ok=True)
    suffix = "" if shard[1] == 1 else f"-{shard[0]}of{shard[1]}"
    for name in sets:
        known = cached_vectors(directory, name)
        path = os.path.join(directory, f"{name}{suffix}.npz")
        vectors = load_npz(path)
        done, started = 0, time.monotonic()

        def add(key, load, vectors=vectors):
            # A picture Pillow cannot open (a HEIC without its plugin, a cut JPEG) or a
            # file that went away is reported and skipped, as eval.embed does: one bad
            # file must not stop the run or lose the vectors not yet saved.
            try:
                with Image.open(io.BytesIO(load())) as opened:
                    thumb = embedding.render(ImageOps.exif_transpose(opened), edge)
                vectors[key] = np.asarray(provider.embed_image(thumb), dtype=np.float32)
            except (OSError, ValueError, Image.DecompressionBombError, providers.InvalidInput) as error:
                print(f"  failed {key}: {error}", flush=True)
                return False
            return True

        def read_file(image):
            with open(image, "rb") as file:
                return file.read()

        if name == "camroll":
            for user in users(base):
                with Archive(user, base) as archive:
                    for photo_id, _when in read_metadata(os.path.join(root(base), user, "metadata.csv")):
                        key = key_of(user, photo_id)
                        if key in known or photo_id not in archive.names or not in_shard(key, shard):
                            continue
                        done += add(key, lambda photo_id=photo_id, archive=archive: archive.read(photo_id))
                        if done and done % 500 == 0:
                            save_npz(path, vectors)
                            print(f"  {name}{suffix}: {done} photos, {(time.monotonic() - started) / done:.2f} s each", flush=True)
        else:
            for key, image in FILE_SETS[name](base):
                if key in known or not in_shard(key, shard):
                    continue
                done += add(key, lambda image=image: read_file(image))
                if done and done % 500 == 0:
                    save_npz(path, vectors)
                    print(f"  {name}{suffix}: {done} photos, {(time.monotonic() - started) / done:.2f} s each", flush=True)
        if done:
            save_npz(path, vectors)
        print(f"{name}{suffix}: {done} photos embedded in {time.monotonic() - started:.0f} s into {path}", flush=True)
    if shard[0] == 0:
        queries_path = os.path.join(directory, QUERY_CACHE_NAME)
        queries = load_npz(queries_path)
        todo = [text for group in signal_queries().values() for text in group if text not in queries]
        for text in todo:
            queries[text] = np.asarray(provider.embed_query(text), dtype=np.float32)
        if todo:
            save_npz(queries_path, queries)
        print(f"{len(todo)} queries embedded into {queries_path}", flush=True)
    provider.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="command", required=True)
    run = sub.add_parser("embed", help="vectors of every photo and of the signals' queries")
    run.add_argument("--model", required=True)
    run.add_argument("--tokens", type=int, default=70)
    run.add_argument("--edge", type=int, default=512)
    run.add_argument("--sets", default=",".join(SETS))
    run.add_argument("--shard", default="0/1", help="I/N: embed only the I-th of N stable parts")
    run.add_argument("--weight-cache", default=None, help="writable folder for the runtime's repacked weights")
    args = parser.parse_args()
    embed(args.model, args.tokens, args.edge, sets=tuple(args.sets.split(",")),
          shard=tuple(int(part) for part in args.shard.split("/")), weight_cache=args.weight_cache)


if __name__ == "__main__":
    main()
