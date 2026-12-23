"""Photo signals S1-S7 for the album-memories experiment (development only).

The cards as decided (docs/research/photo-memories-offline-experiment.md,
section 40 个点; the product decisions in docs/decisions/2026-11-12-photo-memories-offline-decisions.md):

- S1 sharpness and exposure: variance of the Laplacian on the whole picture,
  the largest of a 4 x 4 grid of tiles and inside face boxes ("subject
  sharpness", so a portrait with a soft background is not called blurred);
  mean brightness and the shares of blown (>= 250) and crushed (<= 5) pixels.
  The input is scaled to one fixed long edge first, written into the version,
  because the Laplacian's variance changes with resolution.
- S2 bursts and near-duplicates: within one library, photos at most W apart
  whose vectors' cosine reaches tau are linked; linked photos form a stack.
  Which one a stack keeps belongs to K1; until then the sharpest tile wins.
- S3 screenshots and documents: OCR's document kind, the vector against the
  text route's queries (without 书页, 手写笔记, 试卷) at a stricter threshold,
  and a metadata rule for phone screenshots.
- S4 closed eyes: a face counts when it is at least 64 px wide; it has its
  eyes closed when both eye-blink scores reach tau (Face.blink holds the
  smaller one). No hard line: it ranks, picks within a stack and picks covers.
- S5 place: the nearest GeoNames place (cities1000) within 50 km.
- S6 aesthetics: the best match with positive phrases minus the best match
  with negative ones, on the vectors the library already keeps.
- S7 sensitive pictures: the best match with nudity phrases and with injury
  phrases, each against its own hard line. Places such as hospitals are left
  out on purpose: newborns are photographed there.

NumPy and Pillow only. The Laplacian is OpenCV's cv2.Laplacian(img, CV_64F)
with ksize 1 (kernel [[0,1,0],[1,-4,1],[0,1,0]], border reflected without
repeating the edge, BORDER_REFLECT_101), so the photo service or the Worker
can compute the same value with either library.

A signal that was not computed is None, never 0 (D2).
"""

import bisect
import collections
import csv
import dataclasses
import hashlib
import io
import itertools
import json
import math
import os
import re
import zipfile
from datetime import timedelta

import numpy as np
from PIL import Image, ImageOps

from eval import datasets

# --- S1 -------------------------------------------------------------------
EDGE = 1600
GRID = 4
BLOWN = 250
CRUSHED = 5
MIN_FACE = 64


def s1_version(edge=EDGE):
    return f"s1/v1@{edge}"


# What reading or decoding one bad picture raises: a run skips and counts it, as eval.embed does.
UNREADABLE = (OSError, SyntaxError, ValueError, Image.DecompressionBombError)


def grey(data, edge=EDGE):
    """The picture as float64 luminance, upright, scaled down so its long edge is
    at most `edge` (Lanczos, as the photo service's renders). Pillow's "L" uses
    ITU-R 601 weights, as OpenCV's BGR2GRAY does."""
    with Image.open(io.BytesIO(data)) as opened:
        image = ImageOps.exif_transpose(opened)
        if max(image.size) > edge:
            scale = edge / max(image.size)
            image = image.resize((max(1, round(image.width * scale)), max(1, round(image.height * scale))),
                                 Image.Resampling.LANCZOS)
        return np.asarray(image.convert("L"), dtype=np.float64)


def laplacian(grey_image):
    """cv2.Laplacian(img, cv2.CV_64F) with ksize 1 and BORDER_REFLECT_101."""
    padded = np.pad(grey_image, 1, mode="reflect")
    return (padded[:-2, 1:-1] + padded[2:, 1:-1] + padded[1:-1, :-2] + padded[1:-1, 2:]
            - 4 * padded[1:-1, 1:-1])


def sharpness(grey_image):
    """Variance of the Laplacian over the whole picture."""
    return float(laplacian(grey_image).var())


def tile_sharpness(grey_image, grid=GRID):
    """The largest variance of the Laplacian among grid x grid tiles; the
    Laplacian is taken over the whole picture first, so tile edges add nothing."""
    response = laplacian(grey_image)
    height, width = response.shape
    ys = [round(height * i / grid) for i in range(grid + 1)]
    xs = [round(width * i / grid) for i in range(grid + 1)]
    values = [response[ys[r]:ys[r + 1], xs[c]:xs[c + 1]].var()
              for r in range(grid) for c in range(grid) if ys[r + 1] > ys[r] and xs[c + 1] > xs[c]]
    return float(max(values))


def face_sharpness(grey_image, faces, min_width=MIN_FACE):
    """The largest variance of the Laplacian inside a face box at least min_width
    wide (boxes in pixels of this image), None when no face counts."""
    response = laplacian(grey_image)
    height, width = response.shape
    values = []
    for face in faces:
        x, y, w, h = face.box
        if w < min_width:
            continue
        x0, y0 = max(0, int(x)), max(0, int(y))
        x1, y1 = min(width, math.ceil(x + w)), min(height, math.ceil(y + h))
        if x1 - x0 >= 2 and y1 - y0 >= 2:
            values.append(response[y0:y1, x0:x1].var())
    return float(max(values)) if values else None


def exposure(grey_image):
    return {"brightness": float(grey_image.mean()),
            "clipped_high": float((grey_image >= BLOWN).mean()),
            "clipped_low": float((grey_image <= CRUSHED).mean())}


def s1(data, faces=(), edge=EDGE):
    """S1's values for one encoded picture; faces' boxes are in pixels of the
    image scaled to `edge`."""
    image = grey(data, edge)
    return {"sharpness": sharpness(image), "sharpness_tiles": tile_sharpness(image),
            "sharpness_face": face_sharpness(image, faces), **exposure(image)}


# --- S2 -------------------------------------------------------------------
STACK_WINDOW = timedelta(seconds=30)  # judged on camroll: memories_pairs score, 2026-11-13
STACK_COSINE = 0.97


def stacks(photos, window=STACK_WINDOW, cosine=STACK_COSINE):
    """Stacks of at least two photos, each a list of keys oldest first, the
    stacks themselves oldest first. Only photos with a capture time and a
    vector take part; stacks never cross libraries."""
    parent = {}

    def find(key):
        while parent[key] != key:
            parent[key] = parent[parent[key]]
            key = parent[key]
        return key

    by_library = collections.defaultdict(list)
    for photo in photos:
        if photo.taken_at is not None and photo.vector is not None:
            by_library[photo.library].append(photo)
    order = {}
    for members in by_library.values():
        members.sort(key=lambda p: (p.taken_at, p.key))
        for index, photo in enumerate(members):
            parent[photo.key] = photo.key
            order[photo.key] = (photo.taken_at, photo.key)
            for earlier in reversed(members[:index]):
                if photo.taken_at - earlier.taken_at > window:
                    break
                if float(np.dot(photo.vector, earlier.vector)) >= cosine:
                    a, b = find(photo.key), find(earlier.key)
                    if a != b:
                        parent[max(a, b, key=order.get)] = min(a, b, key=order.get)
    groups = collections.defaultdict(list)
    for key in parent:
        groups[find(key)].append(key)
    found = [sorted(keys, key=order.get) for keys in groups.values() if len(keys) > 1]
    return sorted(found, key=lambda keys: order[keys[0]])


def keep(members, signal="sharpness_tiles"):
    """The photo a stack keeps until K1 decides: the highest signal, a missing
    signal counting below any value; ties go to the earliest."""
    def rank(photo):
        value = photo.signals.get(signal)
        return (value is not None, value if value is not None else 0.0)
    best = members[0]
    for photo in members[1:]:
        if rank(photo) > rank(best):
            best = photo
    return best


def neighbour_pairs(photos, window=timedelta(minutes=2)):
    """Consecutive photos of a library at most `window` apart, with their cosine:
    the candidates people judge as "the same moment or not" (stage 2)."""
    by_library = collections.defaultdict(list)
    for photo in photos:
        if photo.taken_at is not None and photo.vector is not None:
            by_library[photo.library].append(photo)
    pairs = []
    for library in sorted(by_library):
        members = sorted(by_library[library], key=lambda p: (p.taken_at, p.key))
        for a, b in itertools.pairwise(members):
            if b.taken_at - a.taken_at <= window:
                pairs.append((a.key, b.key, float(np.dot(a.vector, b.vector))))
    return pairs


def sample_pairs(pairs, per_bin, edges=(0.0, 0.8, 0.86, 0.9, 0.94, 0.97, 1.01)):
    """Up to per_bin pairs from each cosine bin, picked by a hash of the keys so a
    rerun picks the same ones; bins spread the judging over the thresholds tried."""
    bins = collections.defaultdict(list)
    for pair in pairs:
        index = bisect.bisect_right(edges, pair[2]) - 1
        bins[max(0, min(index, len(edges) - 2))].append(pair)
    chosen = []
    for index in sorted(bins):
        ranked = sorted(bins[index], key=lambda p: hashlib.sha256(f"{p[0]}|{p[1]}".encode()).hexdigest())
        chosen += ranked[:per_bin]
    return chosen


# --- S3 -------------------------------------------------------------------
ROUTE = os.path.join(datasets.REPO, "internal", "photos", "textroute", "route.json")
# Text worth remembering: a child's homework, handwritten notes, pages of a book.
KEPT_FROM_ROUTE = frozenset({"书页", "手写笔记", "试卷"})
OCR_EXCLUDED = frozenset({"id_card", "id_card_back", "bank_card", "bank_slip", "invoice", "receipt"})
SCREENSHOT_NAME = re.compile(r"screenshot|screen[ _-]?shot|截屏|截图|屏幕截图", re.IGNORECASE)
SCREEN_ASPECT = 2.0


def route_queries(path=ROUTE):
    with open(path, encoding="utf-8") as file:
        return json.load(file)["queries"]


def document_queries(path=ROUTE):
    return [query for query in route_queries(path) if query not in KEPT_FROM_ROUTE]


def best_match(vector, query_vectors):
    """The highest cosine between a normalised vector and rows of normalised query vectors."""
    if vector is None or query_vectors is None or len(query_vectors) == 0:
        return None
    return float(np.max(np.asarray(query_vectors) @ vector))


def screenshot(name, media_type=None, taken_at=None, width=0, height=0):
    """S3's metadata rule: a screenshot's file name; any PNG; or a page much
    taller than wide without a capture time. A phone camera never saves PNG, and
    iPhone screenshots carry a capture time (owner review, 2026-12-07: two of them
    went into a trip and the day after it), so a PNG needs no missing time. The
    type comes from media_type, else from the name's extension."""
    if SCREENSHOT_NAME.search(name or ""):
        return True
    if media_type == "image/png" or (not media_type and (name or "").lower().endswith(".png")):
        return True
    if taken_at is not None:
        return False
    short, long = sorted((width or 0, height or 0))
    return short > 0 and long / short >= SCREEN_ASPECT


def s3_reason(document_score, threshold, ocr_kind=None, is_screenshot=False):
    """Why S3 takes a photo out, or None: OCR's kind first (the surest), then
    the vector's hard line, then the screenshot rule."""
    if ocr_kind in OCR_EXCLUDED:
        return f"ocr:{ocr_kind}"
    if document_score is not None and threshold is not None and document_score >= threshold:
        return "document"
    if is_screenshot:
        return "screenshot"
    return None


# --- S4 -------------------------------------------------------------------
BLINK = 0.5


def countable(face, min_width=MIN_FACE):
    return face.kind == "face" and face.box[2] >= min_width


def s4(faces, blink=BLINK, min_width=MIN_FACE):
    """{"countable_faces", "closed_share", "any_closed"}: share of countable
    faces with closed eyes and whether any has; both None when no countable face
    has a blink score (D2: computed with no result is a row, not a zero)."""
    scored = [face for face in faces if countable(face, min_width) and face.blink is not None]
    if not scored:
        return {"countable_faces": 0, "closed_share": None, "any_closed": None}
    closed = sum(face.blink >= blink for face in scored)
    return {"countable_faces": len(scored), "closed_share": closed / len(scored), "any_closed": float(closed > 0)}


# --- S5 -------------------------------------------------------------------
PLACE_KM = 50.0
EARTH_KM = 6371.0088
# A section of a city (GeoNames PPLX: Mitte, Times Square, Mission District)
# stands for the most populous larger place of its country and first-level
# division within this distance: stories and trips work at city level.
ROLL_UP_KM = 30.0
DISTRICT = "PPLX"
# GeoNames entries filed in the wrong country, corrected on load: {geonameid: country}.
# Four of Macao's parishes carry CN, a Guangdong admin1, and the admin2 of the
# neighbouring prefecture, so a trip there was called "Macao and <that city>" (owner
# review, 2026-12-09). Their admin codes are cleared: Macao has no CN province.
COUNTRY_FIXES = {13527308: "MO", 13527315: "MO", 13527316: "MO", 13527318: "MO"}
NAMED_CITY = 100_000  # a place this large can lend its name to its arrondissements


@dataclasses.dataclass(frozen=True)
class Place:
    id: int
    name: str
    lat: float
    lon: float
    country: str
    admin1: str
    admin2: str
    feature: str = ""  # GeoNames feature code: PPL, PPLA, PPLC, PPLX (a section of a city), ...
    population: int = 0


def haversine_km(lat1, lon1, lat2, lon2):
    p1, p2 = math.radians(lat1), math.radians(lat2)
    a = (math.sin((p2 - p1) / 2) ** 2
         + math.cos(p1) * math.cos(p2) * math.sin(math.radians(lon2 - lon1) / 2) ** 2)
    return 2 * EARTH_KM * math.asin(min(1.0, math.sqrt(a)))


def geonames_lines(path):
    """The lines of a GeoNames .txt, or of the .txt of the same name inside a
    .zip as GeoNames publishes them (cities1000.zip holds cities1000.txt)."""
    if path.endswith(".zip"):
        member = os.path.basename(path)[:-4] + ".txt"
        with zipfile.ZipFile(path) as archive, archive.open(member) as raw:
            yield from io.TextIOWrapper(raw, encoding="utf-8")
        return
    with open(path, encoding="utf-8") as file:
        yield from file


def load_places(path):
    """GeoNames cities*.txt or .zip (readme: geonameid, name, asciiname,
    alternatenames, latitude, longitude, feature class, feature code, country
    code, cc2, admin1 code, admin2 code, admin3, admin4, population, ...), with
    the countries of COUNTRY_FIXES corrected."""
    places = []
    for line in geonames_lines(path):
        cols = line.rstrip("\n").split("\t")
        if len(cols) < 12:
            continue
        population = int(cols[14]) if len(cols) > 14 and cols[14].isdigit() else 0
        geonameid, country, admin1, admin2 = int(cols[0]), cols[8], cols[10], cols[11]
        if COUNTRY_FIXES.get(geonameid, country) != country:
            country, admin1, admin2 = COUNTRY_FIXES[geonameid], "", ""
        places.append(Place(geonameid, cols[1], float(cols[4]), float(cols[5]), country, admin1, admin2,
                            cols[7], population))
    return places


def load_chinese_names(path, ids=None):
    """{geonameid: Chinese name} from alternateNamesV2.txt (alternateNameId,
    geonameid, isolanguage, alternate name, isPreferredName, isShortName,
    isColloquial, isHistoric, from, to): zh names, never colloquial or historic
    ones. Simplified tags (zh-CN, zh-Hans, zh-SG) first, then plain zh (often
    traditional script in GeoNames), then traditional tags; the preferred name
    breaks ties."""
    best = {}
    for line in geonames_lines(path):
        cols = line.rstrip("\n").split("\t")
        if len(cols) < 8 or not cols[2].startswith("zh") or cols[6] == "1" or cols[7] == "1":
            continue
        place = int(cols[1])
        if ids is not None and place not in ids:
            continue
        script = 2 if cols[2] in ("zh-CN", "zh-Hans", "zh-SG") else 1 if cols[2] == "zh" else 0
        rank = (script, cols[4] == "1")
        if place not in best or rank > best[place][0]:
            best[place] = (rank, cols[3])
    return {place: simplified(name) for place, (_rank, name) in best.items()}


def simplified(text):
    """Traditional characters to simplified with OpenCC (t2s), which many
    GeoNames places need: their only Chinese name is traditional (紐約市). Without
    OpenCC installed the text is kept as it is."""
    global _T2S
    if _T2S is None:
        try:
            import opencc
        except ImportError:
            _T2S = False
        else:
            _T2S = opencc.OpenCC("t2s")
    return _T2S.convert(text) if _T2S else text


_T2S = None


class PlaceIndex:
    """Nearest place by great-circle distance over a grid of one-degree cells.
    With roll_up, a section of a city answers as the city it belongs to."""

    def __init__(self, places, cell=1.0, roll_up=True, roll_up_km=ROLL_UP_KM):
        self.cell = cell
        self.cells = collections.defaultdict(list)
        for place in places:
            self.cells[self._cell(place.lat, place.lon)].append(place)
        self.parent = self._parents(roll_up_km) if roll_up else {}

    def _parents(self, km):
        """{section ID: Place}. A PPLX goes to the most populous larger place of
        the same country and first-level division within km. So does a place
        named after a larger one there ("Paris 01 Louvre", which GeoNames files
        as PPL): the longest leading run of words that names one wins."""
        def fits(place, other):
            return (other.feature != DISTRICT and other.country == place.country and other.admin1 == place.admin1
                    and other.population > place.population
                    and haversine_km(place.lat, place.lon, other.lat, other.lon) <= km)

        by_name = collections.defaultdict(list)
        for place in self.cells_places():
            if place.feature != DISTRICT and place.population >= NAMED_CITY:
                by_name[place.name].append(place)
        found = {}
        for place in self.cells_places():
            if place.feature == DISTRICT:
                best = None
                for other in self._around(place.lat, place.lon, km):
                    if fits(place, other) and (best is None or (other.population, -other.id) > (best.population, -best.id)):
                        best = other
                if best is not None:
                    found[place.id] = best
                continue
            words = place.name.split(" ")
            for size in range(len(words) - 1, 0, -1):
                named = [other for other in by_name.get(" ".join(words[:size]), ()) if fits(place, other)]
                if named:
                    found[place.id] = max(named, key=lambda other: (other.population, -other.id))
                    break
        return found

    def _around(self, lat, lon, km):
        row, col = self._cell(lat, lon)
        # A degree of latitude is about 111 km; longitude cells shrink towards
        # the poles, so search enough columns to cover km.
        rows = math.ceil(km / (111.0 * self.cell)) + 1
        cols = math.ceil(km / (111.0 * self.cell * max(0.05, math.cos(math.radians(lat))))) + 1
        # Columns wrap at the date line: a photo at 179.9 finds a place at -179.9.
        width = round(360 / self.cell)
        half = width // 2
        columns = {(col + dc + half) % width - half for dc in range(-min(cols, half), min(cols, half) + 1)}
        for dr in range(-rows, rows + 1):
            for c in columns:
                yield from self.cells.get((row + dr, c), ())

    def cells_places(self):
        return [place for members in self.cells.values() for place in members]

    def _cell(self, lat, lon):
        return (math.floor(lat / self.cell), math.floor(lon / self.cell))

    def nearest(self, lat, lon, max_km=PLACE_KM, country=None):
        """(place, km) of the nearest place within max_km, or (None, None); a
        section of a city gives its city, with the km to the section. With
        country, only places of that country (GeoNames country code)."""
        best, best_km = None, None
        for place in self._around(lat, lon, max_km):
            if country is not None and place.country != country:
                continue
            km = haversine_km(lat, lon, place.lat, place.lon)
            if km <= max_km and (best_km is None or (km, place.id) < (best_km, best.id)):
                best, best_km = place, km
        if best is not None:
            best = self.parent.get(best.id, best)
        return best, best_km


def s5(index, lat, lon, max_km=PLACE_KM):
    """{"place", "country", "admin1", "admin2", "place_km"}; the place is None
    beyond max_km (the card then names only the province or the country, which
    needs admin boundaries this index does not hold)."""
    if lat is None or lon is None:
        return {"place": None, "country": None, "admin1": None, "admin2": None, "place_km": None}
    place, km = index.nearest(lat, lon, max_km)
    if place is None:
        return {"place": None, "country": None, "admin1": None, "admin2": None, "place_km": None}
    return {"place": place.id, "country": place.country, "admin1": place.admin1, "admin2": place.admin2, "place_km": km}


# --- S6, S7 and the queries -------------------------------------------------
AESTHETIC_POSITIVE = ["构图好、光线好的照片", "一张很美的照片", "专业摄影作品", "色彩漂亮、清晰的照片", "让人想多看一眼的照片",
                      "a beautiful photo", "a well composed photograph", "a professional photo with great lighting"]
AESTHETIC_NEGATIVE = ["随手拍的模糊照片", "构图混乱的照片", "曝光不好的照片", "一张很普通的照片",
                      "a blurry snapshot", "a badly composed photo", "an underexposed photo"]
NUDITY = ["裸体", "裸露的身体", "只穿内衣的人", "nude", "naked body"]
INJURY = ["伤口", "流血", "手术", "缝针的伤口", "bleeding wound", "surgery"]


def queries():
    """Every phrase the signals compare vectors against, by group."""
    return {"document": document_queries(), "aesthetic_positive": AESTHETIC_POSITIVE,
            "aesthetic_negative": AESTHETIC_NEGATIVE, "nudity": NUDITY, "injury": INJURY}


QUERIES = queries()


def query_matrix(group, query_vectors):
    """The vectors of one group's phrases (from memories_data's query cache), in order."""
    missing = [text for text in QUERIES[group] if text not in query_vectors]
    if missing:
        raise KeyError(f"no vectors for {group} phrases {missing}: run memories_data embed")
    return np.stack([query_vectors[text] for text in QUERIES[group]])


def vector_signals(vector, matrices):
    """S3's document score, S6's aesthetic score and S7's two scores from the
    photo's vector; matrices maps each group to its query vectors."""
    positive = best_match(vector, matrices["aesthetic_positive"])
    negative = best_match(vector, matrices["aesthetic_negative"])
    return {"document": best_match(vector, matrices["document"]),
            "aesthetic": None if positive is None or negative is None else positive - negative,
            "nudity": best_match(vector, matrices["nudity"]),
            "injury": best_match(vector, matrices["injury"])}


# --- The camroll table (stage 1) -----------------------------------------------
CAMROLL_EDGE = 500  # camroll's photos are Flickr's 500 px copies: S1 is measured at that size
TABLE_FIELDS = ("key", "library", "taken_at", "lat", "lon", "sharpness", "sharpness_tiles", "sharpness_face",
                "brightness", "clipped_high", "clipped_low", "document", "aesthetic", "nudity", "injury",
                "place", "place_name", "country", "admin1", "place_km", "stack", "place_display", "utc_offset",
                "media_type")  # media_type only where the key does not end in the file's name


def read_geo(path):
    """{photo ID: (lat, lon)} from memories_yfcc's geo.csv, located rows only."""
    found = {}
    if not os.path.exists(path):
        return found
    with open(path, encoding="utf-8", newline="") as file:
        for row in csv.DictReader(file):
            if row["latitude"] and row["longitude"]:
                found[row["photoid"]] = (float(row["latitude"]), float(row["longitude"]))
    return found


def camroll_table(base=None, model_dir=None, geonames=None, edge=CAMROLL_EDGE, window=STACK_WINDOW, cosine=STACK_COSINE):
    """Every camroll photo's signals (S1, S3/S6/S7 scores, S5) and S2's stacks:
    (rows, stacks). S4 needs faces, which camroll does not have: left out (None)."""
    from eval import memories_data

    vectors = memories_data.cached_vectors(model_dir, "camroll") if model_dir else {}
    photos = memories_data.photos(base, vectors)
    geo = read_geo(os.path.join(memories_data.root(base), "geo.csv"))
    archives = {}

    def image(photo):
        user, photo_id = memories_data.split_key(photo.key)
        archive = archives.get(user) or archives.setdefault(user, memories_data.Archive(user, base))
        return archive.read(photo_id) if photo_id in archive.names else None

    try:
        return signal_table(photos, image, lambda p: geo.get(memories_data.split_key(p.key)[1], (None, None)),
                            model_dir, geonames, edge, window, cosine)
    finally:
        for archive in archives.values():
            archive.close()


# PhotoBench (three real phone albums): metadata.json gives each photo's
# time and GPS; the photos are phone originals, so S1 is measured at the product's
# EDGE (K1 takes percentiles within a library, so the size only has to be the same
# for every photo of it). Keys are photobench:<album>/<file name>, as the trips use.
PHOTOBENCH = "photobench"
PHOTOBENCH_ALBUMS = ("album1", "album2", "album3")


def photobench_photos(base=None, vectors=None):
    """[(Photo, lat, lon, path or None)] for every photo in PhotoBench's metadata;
    path is the extracted original when it is there (photobench/raw/<album>/)."""
    from datetime import datetime

    from eval.memories_types import Photo
    top = os.path.join(base or datasets.ROOT, PHOTOBENCH)
    found = []
    for album in PHOTOBENCH_ALBUMS:
        meta = os.path.join(top, "meta", "protected", album, "images", "metadata", "metadata.json")
        if not os.path.isfile(meta):
            continue
        with open(meta, encoding="utf-8") as file:
            entries = json.load(file)
        for name, entry in sorted(entries.items()):
            key = f"{PHOTOBENCH}:{album}/{name}"
            taken = datetime.fromisoformat(entry["time"]) if entry.get("time") else None
            path = os.path.join(top, "raw", album, name)
            photo = Photo(key=key, library=album, taken_at=taken, vector=(vectors or {}).get(key))
            found.append((photo, entry.get("latitude"), entry.get("longitude"), path if os.path.isfile(path) else None))
    return found


def photobench_table(base=None, model_dir=None, geonames=None, edge=EDGE, window=STACK_WINDOW, cosine=STACK_COSINE):
    """PhotoBench's signals and stacks, as camroll_table; S1 only where the original
    has been extracted, the vector scores only where it has a vector."""
    from eval import memories_data

    vectors = memories_data.cached_vectors(model_dir, PHOTOBENCH) if model_dir else {}
    entries = photobench_photos(base, vectors)
    where = {photo.key: (lat, lon, path) for photo, lat, lon, path in entries}

    def image(photo):
        path = where[photo.key][2]
        if path is None:
            return None
        with open(path, "rb") as file:
            return file.read()

    return signal_table([photo for photo, *_rest in entries], image, lambda p: where[p.key][:2],
                        model_dir, geonames, edge, window, cosine, display=True)


# The team library (colleagues' phone uploads, 2026-12-02): memories_teamlib_fetch saves
# each person's originals under teamlib/P<n>/ with manifest.csv. Keys are
# teamlib:P<n>/<relpath>, one library per person, still images only (memories_data's
# TEAMLIB_STILLS; videos stay out). Phone originals, so S1 at EDGE. teamlib_photos and
# photobench_photos are the only readers of these libraries: memories_trips uses them too,
# so a photo has one capture time and one place in every module.
TEAMLIB = "teamlib"


def teamlib_capture_time(row):
    """The product's reading: the EXIF time is local; without it the NAS's UTC time, moved by
    the EXIF offset where there is one; otherwise none. Naive local datetime or None."""
    from datetime import datetime, timedelta

    if row.get("exif_taken_at"):
        return datetime.fromisoformat(row["exif_taken_at"])
    api = row.get("api_taken_at") or ""
    if not api or api.startswith("0001-01-01"):
        return None
    utc = datetime.fromisoformat(api.replace("Z", "+00:00"))
    offset = row.get("offset") or ""
    if len(offset) == 6 and offset[0] in "+-" and offset[3] == ":":
        sign = 1 if offset[0] == "+" else -1
        utc = utc + sign * timedelta(hours=int(offset[1:3]), minutes=int(offset[4:6]))
    return utc.replace(tzinfo=None)


def teamlib_dropped(base=None):
    """Keys the dedup (runs/memories/teamlib-duplicates.csv: dropped, kept, cosine) leaves out:
    the same picture twice in one library, cosine >= 0.98, the GPS / camera / larger copy kept."""
    path = os.path.join(base or datasets.ROOT, "runs", "memories", "teamlib-duplicates.csv")
    if not os.path.isfile(path):
        return frozenset()
    with open(path, encoding="utf-8", newline="") as file:
        return frozenset(row["dropped"] for row in csv.DictReader(file))


def teamlib_filled(base=None):
    """{key: (taken_at, lat, lon)} from runs/memories/teamlib-filled.csv: the file's own time
    and place, else a time from the burst numbering or a near copy and a place borrowed from photos
    taken close by; None where it stays unknown. Empty when the file is not there."""
    from datetime import datetime

    path = os.path.join(base or datasets.ROOT, "runs", "memories", "teamlib-filled.csv")
    if not os.path.isfile(path):
        return {}
    filled = {}
    with open(path, encoding="utf-8", newline="") as file:
        for row in csv.DictReader(file):
            taken = datetime.fromisoformat(row["taken_at"]) if row.get("taken_at") else None
            lat = float(row["lat"]) if row.get("lat") else None
            lon = float(row["lon"]) if row.get("lon") else None
            filled[row["key"]] = (taken, lat, lon)
    return filled


def teamlib_photos(base=None, vectors=None):
    """[(Photo, lat, lon, path or None)] for every still image in the team library's manifests,
    less the duplicates teamlib-duplicates.csv names; times and places from teamlib-filled.csv
    where it has the photo, so S2's stacks and S5's places match the trips and the pipeline."""
    from eval import memories_data
    from eval.memories_types import Photo

    top = os.path.join(base or datasets.ROOT, TEAMLIB)
    dropped = teamlib_dropped(base)
    filled = teamlib_filled(base)
    found = []
    for person, row in sorted(memories_data.teamlib_rows(base), key=lambda item: (item[0], item[1]["relpath"])):
        key = f"{TEAMLIB}:{person}/{row['relpath']}"
        if row.get("kind") not in memories_data.TEAMLIB_STILLS or key in dropped:
            continue
        path = os.path.join(top, person, *row["relpath"].split("/"))
        lat, lon = (float(row["lat"]), float(row["lon"])) if row.get("lat") and row.get("lon") else (None, None)
        # A phone without a fix records 0/0, which reads as NaN or as 0, 0: neither is a place.
        if lat is not None and (not (math.isfinite(lat) and math.isfinite(lon)) or (lat, lon) == (0.0, 0.0)):
            lat = lon = None
        taken = teamlib_capture_time(row)
        if key in filled:
            taken, lat, lon = filled[key]
        photo = Photo(key=key, library=person, taken_at=taken, vector=(vectors or {}).get(key))
        found.append((photo, lat, lon, path if os.path.isfile(path) else None))
    return found


def teamlib_offsets(base=None):
    """{key: UTC offset in minutes} for the photos whose own EXIF gives both the time and
    the offset, as a phone writes them; a time teamlib-filled.csv took from elsewhere (a
    burst's numbering, a near copy), or a NAS time with no EXIF behind it, gets none
    (titles trust only a phone's own clock for 夜 / 午后)."""
    top = os.path.join(base or datasets.ROOT, TEAMLIB)
    borrowed = set()
    path = os.path.join(base or datasets.ROOT, "runs", "memories", "teamlib-filled.csv")
    if os.path.isfile(path):
        with open(path, encoding="utf-8", newline="") as file:
            borrowed = {row["key"] for row in csv.DictReader(file) if row.get("time_source") != "file"}
    offsets = {}
    for person in sorted(os.listdir(top)) if os.path.isdir(top) else []:
        manifest = os.path.join(top, person, "manifest.csv")
        if not os.path.isfile(manifest):
            continue
        with open(manifest, encoding="utf-8", newline="") as file:
            for row in csv.DictReader(file):
                key = f"{TEAMLIB}:{person}/{row['relpath']}"
                offset = row.get("offset") or ""
                if (key not in borrowed and row.get("exif_taken_at") and len(offset) == 6 and offset[0] in "+-"
                        and offset[3] == ":"):
                    sign = 1 if offset[0] == "+" else -1
                    offsets[key] = sign * (int(offset[1:3]) * 60 + int(offset[4:6]))
    return offsets


def teamlib_table(base=None, model_dir=None, geonames=None, edge=EDGE, window=STACK_WINDOW, cosine=STACK_COSINE):
    """The team library's signals and stacks, as photobench_table, with each phone photo's UTC offset."""
    from eval import memories_data

    vectors = memories_data.cached_vectors(model_dir, TEAMLIB) if model_dir else {}
    entries = teamlib_photos(base, vectors)
    where = {photo.key: (lat, lon, path) for photo, lat, lon, path in entries}

    def image(photo):
        path = where[photo.key][2]
        if path is None:
            return None
        with open(path, "rb") as file:
            return file.read()

    rows, found = signal_table([photo for photo, *_rest in entries], image, lambda p: where[p.key][:2],
                               model_dir, geonames, edge, window, cosine, display=True)
    offsets = teamlib_offsets(base)
    for key, row in rows.items():
        row["utc_offset"] = offsets.get(key)
    return rows, found


def signal_table(photos, image, location, model_dir=None, geonames=None, edge=EDGE, window=STACK_WINDOW,
                 cosine=STACK_COSINE, display=False):
    """(rows, stacks) for photos: image(photo) gives its bytes or None, location(photo)
    its (lat, lon) or Nones; model_dir holds the query vectors for S3/S6/S7. With
    display, place_display holds the name a reader knows (memories_trips' naming,
    A 2026-11-19: a section without a Chinese name takes its city's); place_name stays
    S5's own for judged results. A picture that cannot be read keeps its row, without
    S1's values, and is reported at the end."""
    from eval import memories_data

    matrices = None
    if model_dir:
        queries_cache = memories_data.load_npz(os.path.join(model_dir, memories_data.QUERY_CACHE_NAME))
        matrices = {group: query_matrix(group, queries_cache) for group in QUERIES}
    index = None
    if geonames:
        places = load_places(os.path.join(geonames, "cities1000.zip"))
        index = PlaceIndex(places)
    rows, unreadable = {}, []
    for photo in sorted(photos, key=lambda p: (p.library, p.key)):
        row = {"key": photo.key, "library": photo.library,
               "taken_at": photo.taken_at.isoformat(sep=" ") if photo.taken_at else None,
               "media_type": photo.media_type}
        try:
            data = image(photo)
            if data is not None:
                row.update(s1(data, (), edge))
        except UNREADABLE as error:
            unreadable.append(f"{photo.key}: {error}")
        if matrices is not None and photo.vector is not None:
            row.update(vector_signals(photo.vector, matrices))
        lat, lon = location(photo)
        row.update({"lat": lat, "lon": lon})
        if index is not None:
            row.update(s5(index, lat, lon))
        rows[photo.key] = row
    if unreadable:
        print(f"{len(unreadable)} pictures could not be read and have no S1 values, such as {unreadable[:5]}", flush=True)
    if index is not None:
        ids = {row["place"] for row in rows.values() if row.get("place") is not None}
        names = load_chinese_names(os.path.join(geonames, "alternateNamesV2.zip"), ids)
        by_id = {place.id: place.name for place in index.cells_places()}
        for row in rows.values():
            if row.get("place") is not None:
                row["place_name"] = names.get(row["place"], by_id.get(row["place"]))
        if display:
            from eval import memories_trips  # it imports this module at its top
            dests = memories_trips.load_destinations(geonames, places)
            place_of = {place.id: place for place in index.cells_places()}
            for row in rows.values():
                if row.get("place") is not None:
                    row["place_display"] = dests.display(place_of[row["place"]])
    found = stacks(photos, window, cosine)
    for number, keys in enumerate(found):
        for key in keys:
            rows[key]["stack"] = number
    return rows, found


def write_table(path, rows):
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    with open(path, "w", encoding="utf-8", newline="") as file:
        writer = csv.DictWriter(file, TABLE_FIELDS, extrasaction="ignore")
        writer.writeheader()
        for key in sorted(rows):
            writer.writerow({field: "" if rows[key].get(field) is None else rows[key][field] for field in TABLE_FIELDS})


def read_table(path):
    """{key: {signal: float or None}} of a written table, for Photo.signals."""
    text = {"key", "library", "taken_at", "place_name", "country", "admin1", "place_display", "media_type"}
    table = {}
    with open(path, encoding="utf-8", newline="") as file:
        for row in csv.DictReader(file):
            table[row["key"]] = {k: (v if k in text else (float(v) if v != "" else None)) for k, v in row.items() if k != "key"}
    return table


def main():
    import argparse

    parser = argparse.ArgumentParser(description="Signals of every camroll, PhotoBench or team-library photo (stage 1)")
    parser.add_argument("--set", choices=("camroll", PHOTOBENCH, TEAMLIB), default="camroll")
    parser.add_argument("--model-dir", required=True, help="cache/<model ID>-e512 under $ANAS_DATASETS")
    parser.add_argument("--geonames", default=os.path.join(datasets.ROOT, "geonames"))
    parser.add_argument("--out", help="default runs/memories/<set>-signals.csv")
    args = parser.parse_args()
    out = args.out or os.path.join(datasets.ROOT, "runs", "memories", f"{args.set}-signals.csv")
    table = {PHOTOBENCH: photobench_table, TEAMLIB: teamlib_table}.get(args.set, camroll_table)
    rows, found = table(model_dir=args.model_dir, geonames=args.geonames)
    write_table(out, rows)
    with open(os.path.splitext(out)[0].replace("signals", "stacks") + ".json", "w", encoding="utf-8") as file:
        json.dump(found, file, ensure_ascii=False)
    located = sum(row.get("lat") is not None for row in rows.values())
    print(f"{len(rows)} photos, {len({row['library'] for row in rows.values()})} libraries, "
          f"{sum(row.get('sharpness') is not None for row in rows.values())} with S1, "
          f"{sum(row.get('nudity') is not None for row in rows.values())} with a vector, {located} located, "
          f"{sum(row.get('place') is not None for row in rows.values())} with a place, {len(found)} stacks -> {out}")


if __name__ == "__main__":
    main()
