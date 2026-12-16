"""R5 trips: home cities by vote of days, then runs of photos away from all of them.

As the R5 card decided (the user, 2026-11-12; H1 + T1):

- Home cities (H1). For each month of a library, look at the located days in
  the months from six before to six after it; every city that holds at least
  HOME_SHARE of those days is a home city that month. A library may have
  several (work, parents' town), and after a move both towns count for half a
  year, so the old town's everyday photos never become a trip. A month whose
  window has too few located days has no home city and yields no trip.
- A located photo is away when its city is not a home city of its month and it
  lies more than AWAY_KM from every home city's centre.
- A trip (T1) is a run of photos, in capture order, from the first away photo
  after home to the last away photo before the next home photo. Photos without
  a location that fall between two away photos belong to it; a gap of GAP_DAYS
  whole days without any photo cuts it in two. It counts when it holds at
  least MIN_PHOTOS photos over at least MIN_DAYS local days; same-day outings
  are left to events (R1).
- The story key is trip:<local date of the first photo> (D1); the library is
  not in the key because stories are kept per library. Two trips of one
  library never overlap, so no two share a departure day.

Homes and trips are recomputed on each run, like S2's stacks. The photo
service's version takes these same rules (D3); this is the experiment's.

    python -m eval.memories_trips [--source camroll|photobench] [--geonames <dir>] [--out <file>]

Chinese destinations are named by prefecture-level city (prefecture), so repeat
visits to one city are counted as one destination (R5, the user 2026-11-19); a place
without a Chinese name is named by a larger place nearby or its province or state
(Destinations), so a lesser place never stands in for the main one.

Two corrections to a trip's destinations (R5, the user 2026-11-20, after two titles
of the travel retest were judged untrue for a destination the photos never
showed); like the naming, they change no trip, only its destinations
(trip_places): the home city's prefecture is not a destination, and a place
across a border that is barely nearer than one of the trip's own country does
not count.
"""

import collections
import json
import math
import os
import re
from datetime import date

from eval import datasets, memories_signals

HOME_SHARE = 0.15
HOME_MONTHS = 6  # on each side of the month
MIN_HOME_DAYS = 10  # located days a window needs before it names any home city
AWAY_KM = 10.0
GAP_DAYS = 3
MIN_PHOTOS = 20
MIN_DAYS = 2
BORDER_RATIO = 1.25  # a place of the trip's own country at most this many times as far wins over one across a border


def month_index(day):
    return day.year * 12 + day.month - 1


def home_cities(days_by_place, share=HOME_SHARE, months=HOME_MONTHS, min_days=MIN_HOME_DAYS):
    """{month index: frozenset of home place IDs} from {place: set of local dates}.

    Every month from the first located month to the last gets an entry; months
    whose window holds fewer than min_days located days get an empty set."""
    by_month = collections.defaultdict(lambda: collections.defaultdict(set))
    for place, days in days_by_place.items():
        for day in days:
            by_month[month_index(day)][place].add(day)
    if not by_month:
        return {}
    first, last = min(by_month), max(by_month)
    homes = {}
    for month in range(first, last + 1):
        window = collections.defaultdict(set)
        for other in range(month - months, month + months + 1):
            for place, days in by_month.get(other, {}).items():
                window[place] |= days
        located = set().union(*window.values()) if window else set()
        if len(located) < min_days:
            homes[month] = frozenset()
            continue
        homes[month] = frozenset(place for place, days in window.items() if len(days) >= share * len(located))
    return homes


def _state(photo, place, homes, centres, away_km):
    """"away", "home", None when the photo has no location, or "unknown" when
    its month has no home city (which ends a trip, like coming home)."""
    if photo.lat is None or photo.lon is None:
        return None
    home = homes.get(month_index(photo.taken_at.date()), frozenset())
    if not home:
        return "unknown"
    if place in home:
        return "home"
    for centre in home:
        lat, lon = centres[centre]
        if memories_signals.haversine_km(photo.lat, photo.lon, lat, lon) <= away_km:
            return "home"
    return "away"


def prefecture(place):
    """The destination a trip names for a place: in China its prefecture-level city
    (GeoNames admin2, e.g. 临潼 and 西安's other districts are all 西安), so "第 N 次到西安" counts
    visits to one city (R5, the user 2026-11-19); elsewhere the place itself, because
    other countries' admin2 are counties or districts. Homes and away are still
    decided per place, so this changes no trip, only how its destinations group."""
    if place.country == "CN" and place.admin2:
        return f"admin2:CN.{place.admin1}.{place.admin2}"
    return place.id


PREFECTURE_COUNTRIES = ("CN", "TW")  # named by GeoNames admin2: prefecture-level cities, Taiwan's counties
CN_NEARBY_KM = 30.0  # a place there without one takes that of a place this near
NAMED_NEARBY_KM = 50.0  # a place abroad without a Chinese name takes a larger named place this near
CITY_REGIONS = {"HK": "香港", "MO": "澳门"}  # counted whole, like a prefecture-level city
SEATS = ("PPLC", "PPLA", "PPLA2")  # a seat GeoNames files without a prefecture is its own
NAME_SUFFIXES = ("特别自治市", "特别市", "广域市", "市")
SHI_COUNTRIES = ("CN", "TW", "HK", "MO", "JP", "KR")  # where 市 is always an administrative suffix
KNOWN_POPULATION = 100_000  # a place in China or Taiwan this big is shown by its own name
KNOWN_SUFFIXES = ("区", "县", "市", "旗")  # so is a district or county, whose name says what it is
# Hong Kong and Macao place names write 咀 (headland) where the mainland writes 嘴;
# GeoNames gives some of them both under one tag, the mainland one first.
REGION_SPELLING = {"嘴": "咀"}


def short_name(name, country="CN", english=None):
    """A destination's name without its administrative suffix: 西安市, 釜山广域市,
    世宗特别自治市 and 芭提雅市 read 西安, 釜山, 世宗 and 芭提雅. Outside East Asia 市 stays
    when it translates "City" (泽西市, Jersey City; 纽约市), and a name that would
    keep one character (沙市) keeps it."""
    for suffix in NAME_SUFFIXES:
        if suffix == "市" and country not in SHI_COUNTRIES and (english is None or english.endswith(" City")):
            continue
        if name.endswith(suffix) and len(name) - len(suffix) >= 2:
            return name[: -len(suffix)]
    return name


class Destinations:
    """What a trip calls a place, so that every destination has a name a reader
    knows, in Chinese where GeoNames has one (R5; A for B, 2026-11-19):

    - in China, its prefecture-level city (prefecture). A place GeoNames files
      without one takes that of the nearest place with one within CN_NEARBY_KM,
      of its own province first (爱辉 is 黑河), then of any province,
      since GeoNames files some places in no province or the wrong one; a seat
      (三门峡) is its own. Taiwan likewise by county or city (a village there is
      its county);
    - Hong Kong and Macao are one destination each (香港, 澳门);
    - elsewhere the place itself when it has a Chinese name, else, among the
      more populous places of its country with one within NAMED_NEARBY_KM, the
      one with the most people for its distance (population / km², so a big city
      near by beats a small town nearer: Cleveland Park is 华盛顿, not 亚当斯摩根),
      else its first-level
      division.

    Called with a Place it gives the destination key: a place ID,
    "admin2:<CN|TW>.<admin1>.<admin2>", "admin1:<country>.<admin1>" or
    "region:<country>"; get(key) gives its name. Only how destinations group and
    what they are called change: home and away are still decided per place."""

    def __init__(self, places, chinese, admin1=None, admin2=None):
        self.chinese = chinese  # {geonameid: Chinese name}
        self.admin1 = admin1 or {}  # {"<country>.<admin1>": (English name, geonameid)}
        self.admin2 = admin2 or {}  # {"admin2:<CN|TW>.<admin1>.<admin2>": name}
        self.english = {place.id: place.name for place in places}
        self.country = {place.id: place.country for place in places}
        self.index = memories_signals.PlaceIndex(places, roll_up=False)
        self.found = {}

    def __call__(self, place):
        if place.id not in self.found:
            self.found[place.id] = self._resolve(place)
        return self.found[place.id]

    def _resolve(self, place):
        if place.country in CITY_REGIONS:
            return f"region:{place.country}"
        if place.country in PREFECTURE_COUNTRIES:
            target = place
            if not place.admin2 and not (place.feature in SEATS and place.id in self.chinese):
                target = self._best(place, CN_NEARBY_KM,
                                    lambda other: other.country == place.country and other.admin2,
                                    lambda other, km: (other.admin1 != place.admin1, km))
            if target is not None and target.admin2:
                return f"admin2:{place.country}.{target.admin1}.{target.admin2}"
        if place.id in self.chinese:
            return place.id
        named = self._best(place, NAMED_NEARBY_KM,
                           lambda other: (other.country == place.country and other.population > place.population
                                          and other.feature != memories_signals.DISTRICT
                                          and other.id in self.chinese),
                           lambda other, km: (-other.population / max(km, 1.0) ** 2,))
        if named is not None:
            return named.id
        if place.admin1 and f"{place.country}.{place.admin1}" in self.admin1:
            return f"admin1:{place.country}.{place.admin1}"
        return place.id

    def _best(self, place, km, fits, rank):
        """The place within km that fits with the lowest rank(other, distance)."""
        best = None
        for other in self.index._around(place.lat, place.lon, km):
            if other.id == place.id or not fits(other):
                continue
            distance = memories_signals.haversine_km(place.lat, place.lon, other.lat, other.lon)
            if distance > km:
                continue
            key = (*rank(other, distance), other.id)
            if best is None or key < best[0]:
                best = (key, other)
        return best[1] if best else None

    def get(self, key, default=None):
        """The destination's name: Chinese without its suffix when GeoNames has one,
        else English."""
        if isinstance(key, int):
            return self.local_name(key) or self.english.get(key, default)
        kind, _, code = key.partition(":")
        if kind == "admin2":
            return self.admin2.get(key, default)
        if kind == "region":
            return CITY_REGIONS.get(code, default)
        if kind == "admin1" and code in self.admin1:
            english, geonameid = self.admin1[code]
            name = self.chinese.get(geonameid)
            return short_name(name, code.split(".")[0], english) if name else english
        return default

    def local_name(self, place_id):
        """A place's own Chinese name (for a title: 临潼 rather than 西安), or None.
        Hong Kong and Macao names take their own spelling (REGION_SPELLING)."""
        name = self.chinese.get(place_id)
        if not name:
            return None
        country = self.country.get(place_id, "")
        name = short_name(name, country, self.english.get(place_id))
        if country in CITY_REGIONS:
            for mainland, local in REGION_SPELLING.items():
                name = name.replace(mainland, local)
        return name

    def known(self, place):
        """Whether a reader knows a place in China or Taiwan by its own name: a seat, a
        town of KNOWN_POPULATION, or a district or county (its name says so)."""
        name = self.chinese.get(place.id) or ""
        return (place.feature in SEATS or (place.population or 0) >= KNOWN_POPULATION
                or name.endswith(KNOWN_SUFFIXES))

    def display(self, place):
        """A single place for a reader (an event card's 地点): its own Chinese name,
        else its destination's (Dongxing -> 防城港, Cleveland Park -> 华盛顿, Aus -> 卡拉斯区).
        In China and Taiwan a village or a subdistrict a reader would not know by name
        is its prefecture instead (owner review, 2026-12-07: a village name left the
        owner asking where it was; a town that shares a famous city's name read as it)."""
        own = self.local_name(place.id)
        if own and place.country in PREFECTURE_COUNTRIES and not self.known(place):
            own = None
        return own or self.get(self(place))


def load_destinations(geonames, places):
    """Destinations from a GeoNames folder (admin1CodesASCII.txt, admin2Codes.txt,
    alternateNamesV2.zip) over `places` (memories_signals.load_places of its
    cities1000.zip). One pass over the alternate names reads the Chinese name of
    every place and division a destination may be named by (about a minute)."""
    admin1 = admin_codes(os.path.join(geonames, "admin1CodesASCII.txt"))
    admin2_path = os.path.join(geonames, "admin2Codes.txt")
    wanted = ({place.id for place in places} | {geonameid for _name, geonameid in admin1.values()}
              | {geonameid for _name, geonameid in
                 admin_codes(admin2_path, tuple(f"{country}." for country in PREFECTURE_COUNTRIES)).values()})
    chinese = memories_signals.load_chinese_names(os.path.join(geonames, "alternateNamesV2.zip"), wanted)
    return Destinations(places, chinese, admin1, admin2_names(admin2_path, lambda _ids: chinese))


def library_trips(photos, index, names=None, share=HOME_SHARE, away_km=AWAY_KM, gap_days=GAP_DAYS,
                  min_photos=MIN_PHOTOS, min_days=MIN_DAYS, min_home_days=MIN_HOME_DAYS, group=prefecture):
    """The trips of one library's photos (Photo with key, taken_at, lat, lon)."""
    timed = sorted((p for p in photos if p.taken_at is not None), key=lambda p: (p.taken_at, p.key))
    place_of, centres, located, places = {}, {}, {}, {}
    days_by_place = collections.defaultdict(set)
    for photo in timed:
        if photo.lat is None or photo.lon is None:
            continue
        place, km = index.nearest(photo.lat, photo.lon)
        if place is None:
            continue
        place_of[photo.key] = place.id
        located[photo.key] = (place, km)
        places[place.id] = place
        centres[place.id] = (place.lat, place.lon)
        days_by_place[place.id].add(photo.taken_at.date())
    homes = home_cities(days_by_place, share, min_days=min_home_days)
    names = {} if names is None else names
    found = []
    run, last_away, previous = [], None, None

    def close():
        if last_away is None:
            return
        members = run[: last_away + 1]  # unlocated photos after the last away photo stay out
        start, end = members[0].taken_at, members[-1].taken_at
        days = (end.date() - start.date()).days + 1
        if len(members) >= min_photos and days >= min_days:
            home = {place for month in {month_index(p.taken_at.date()) for p in members} for place in homes.get(month, ())}
            destination_of, local_of, countries = trip_places(members, located, index, [places[h] for h in sorted(home)],
                                                              names, group)
            found.append(_trip(members, start, end, days, destination_of, names, local_of, countries))

    for photo in timed:
        if run and previous is not None and (photo.taken_at.date() - previous.date()).days - 1 >= gap_days:
            close()
            run, last_away = [], None
        state = _state(photo, place_of.get(photo.key), homes, centres, away_km)
        if state == "away":
            run.append(photo)
            last_away = len(run) - 1
        elif state is None:  # no location: kept only if an away photo follows
            if run:
                run.append(photo)
        else:  # home, or a month with no known home: the trip ends
            close()
            run, last_away = [], None
        previous = photo.taken_at
    close()
    return found


def trip_places(members, located, index, home, names=None, group=prefecture, ratio=BORDER_RATIO):
    """({photo key: destination}, {photo key: place ID}, {place ID: country}) for
    a trip's located photos (located: {photo key: (Place, km)} from
    index.nearest), after two corrections that change no trip, only what its
    destinations are (R5, the user 2026-11-20):

    - Near a border the nearest GeoNames place can be across it: on a shore, a
      village on an island across a strait may lie a little nearer than the
      centre of the city the photo was taken in. A photo whose place is not in
      the country where the trip spent the most days (then took the most
      photos) takes the nearest place of that country instead when that one is
      at most `ratio` times as far. A tie in both corrects nothing.
    - A home city's destination (its prefecture in China; `home`: the home
      cities of the trip's months) is not one of the trip's: photos there are
      the way out or back, a station or an airport of the home city more than
      AWAY_KM from its centre. Unless the trip went nowhere else, or the home
      is named only by its province or state (level "admin1"), which is too
      large to call home: a town there is no part of the way out."""
    names = {} if names is None else names

    def key_of(place):
        return group(place) if group else place.id

    days_in, photos_in = collections.defaultdict(set), collections.Counter()
    for photo in members:
        if photo.key in located:
            days_in[located[photo.key][0].country].add(photo.taken_at.date())
            photos_in[located[photo.key][0].country] += 1

    def weight(country):
        return len(days_in[country]), photos_in[country]

    ranked = sorted(days_in, key=lambda country: (tuple(-w for w in weight(country)), country))
    main = ranked[0] if len(ranked) == 1 or (ranked and weight(ranked[0]) > weight(ranked[1])) else None
    chosen = {}
    for photo in members:
        if photo.key not in located:
            continue
        place, km = located[photo.key]
        if main is not None and place.country != main:
            other, other_km = index.nearest(photo.lat, photo.lon, country=main)
            if other is not None and other_km <= ratio * km:
                place = other
        chosen[photo.key] = place
    home_keys = {key_of(place) for place in home} - {key for key in map(key_of, home) if level(key) == "admin1"}
    home_names = {names.get(key) for key in home_keys} - {None}

    def at_home(key):
        return key in home_keys or names.get(key) in home_names

    destination_of = {photo: key_of(place) for photo, place in chosen.items()}
    if not all(at_home(key) for key in destination_of.values()):
        destination_of = {photo: key for photo, key in destination_of.items() if not at_home(key)}
    return (destination_of, {photo: chosen[photo].id for photo in destination_of},
            {chosen[photo].id: chosen[photo].country for photo in destination_of})


def _trip(members, start, end, days, destination_of, names, place_of=None, countries=None):
    """A trip's record. Destinations are grouped by destination_of (a Chinese
    prefecture, a place, ...), and destinations with one name are one (a seat
    and its prefecture are both 三门峡); "place" is the key most of its photos have.
    Each also names "local", the place inside it with the most days, whose own name
    a title can use (临潼 rather than 西安; visits are still counted by 西安), and
    "country", local's GeoNames country (countries: {place ID: country}).
    "countries" are the trip's countries by the days its destinations' photos
    were taken there, most first ([{"country", "days"}]): what a card lists,
    after trip_places' corrections rather than by each photo's own nearest
    place, and by distinct days, since a city and its district on one day are
    one day of that country, not two."""
    days_at = collections.defaultdict(set)
    count_at = collections.Counter()
    keys_at = collections.defaultdict(collections.Counter)
    local_days = collections.defaultdict(lambda: collections.defaultdict(set))
    country_days, country_count = collections.defaultdict(set), collections.Counter()
    for photo in members:
        destination = destination_of.get(photo.key)
        if destination is not None:
            name = names.get(destination)
            merged = ("name", name) if name else ("key", destination)
            days_at[merged].add(photo.taken_at.date())
            count_at[merged] += 1
            keys_at[merged][destination] += 1
            local = (place_of or destination_of).get(photo.key)
            local_days[merged][local].add(photo.taken_at.date())
            country = (countries or {}).get(local)
            if country:
                country_days[country].add(photo.taken_at.date())
                country_count[country] += 1
    # str(): keys mix place IDs (int) and groups (str)
    order = sorted(days_at, key=lambda m: (-len(days_at[m]), -count_at[m], str(m)))

    def place_of_group(merged):
        keys = keys_at[merged]
        return min(keys, key=lambda k: (-keys[k], str(k)))

    def local_of(merged):
        places = local_days[merged]
        return max(sorted(places, key=str), key=lambda q: len(places[q]))

    destinations = []
    for merged in order:
        place, local = place_of_group(merged), local_of(merged)
        destinations.append({"place": place, "name": names.get(place), "level": level(place),
                             "days": len(days_at[merged]), "local": local, "country": (countries or {}).get(local)})
    by_days = sorted(country_days, key=lambda c: (-len(country_days[c]), -country_count[c], c))
    return {"key": f"trip:{start.date().isoformat()}", "start": start, "end": end,
            "photos": [photo.key for photo in members], "destinations": destinations, "days": days,
            "countries": [{"country": c, "days": len(country_days[c])} for c in by_days]}


def level(key):
    """What a destination key names: "place" (a city or town), "admin2" (a Chinese
    prefecture-level city, a Taiwanese county or city), "region" (Hong Kong, Macao)
    or "admin1" (a province or state, when nothing nearer has a Chinese name: a
    title may prefer the country to "卡拉斯区")."""
    return "place" if isinstance(key, int) else key.partition(":")[0]


def trips(photos, index, names=None, **params):
    """{library: [trip, ...]} for photos of any number of libraries. A trip is
    {"key": "trip:<YYYY-MM-DD>", "start", "end" (datetimes of the first and
    last photo; R6 rule 5 uses them), "photos": [key, ...], "destinations":
    [{"place", "name", "days"}, ...] by days there, most first, "days": local
    days spanned}. `index` is a memories_signals.PlaceIndex; `names` maps place
    IDs to display names."""
    by_library = collections.defaultdict(list)
    for photo in photos:
        by_library[photo.library].append(photo)
    return {library: library_trips(members, index, names, **params) for library, members in sorted(by_library.items())}


def camroll_photos(base=None):
    """camroll's photos with the YFCC locations memories_yfcc fetched."""
    from eval import memories_data

    found = memories_data.photos(base)
    geo = memories_signals.read_geo(os.path.join(memories_data.root(base), "geo.csv"))
    for photo in found:
        _user, photo_id = memories_data.split_key(photo.key)
        photo.lat, photo.lon = geo.get(photo_id, (None, None))
    return found


def _json(value):
    if isinstance(value, date):
        return value.isoformat(sep=" ") if hasattr(value, "hour") else value.isoformat()
    raise TypeError(type(value))


def admin_codes(path, prefix=""):
    """{code: (English name, geonameid)} from GeoNames admin1CodesASCII.txt or
    admin2Codes.txt (code, name, ascii name, geonameid), codes starting with prefix."""
    rows = {}
    with open(path, encoding="utf-8") as file:
        for line in file:
            cols = line.rstrip("\n").split("\t")
            if len(cols) >= 4 and cols[0].startswith(prefix) and cols[3].isdigit():
                rows[cols[0]] = (cols[1], int(cols[3]))
    return rows


def admin2_names(path, chinese_names):
    """{"admin2:<CN|TW>.<admin1>.<admin2>": display name} from GeoNames admin2Codes.txt.
    The Chinese name comes from chinese_names(ids) without its suffix (西安市 ->
    西安), else the English one without " Shi"."""
    rows = admin_codes(path, tuple(f"{country}." for country in PREFECTURE_COUNTRIES))
    chinese = chinese_names({geonameid for _name, geonameid in rows.values()})
    names = {}
    for code, (english, geonameid) in rows.items():
        name = chinese.get(geonameid)
        names[f"admin2:{code}"] = short_name(name) if name else english.removesuffix(" Shi")
    return names


def photobench_photos(root):
    """PhotoBench's photos (keys photobench:albumN/<file name>) with the capture time
    and location of its metadata.json (the Protected release's, per album)."""
    from datetime import datetime

    from eval.memories_types import Photo

    found = []
    for album in sorted(os.listdir(os.path.join(root, "meta", "protected"))):
        path = os.path.join(root, "meta", "protected", album, "images", "metadata", "metadata.json")
        with open(path, encoding="utf-8") as file:
            rows = json.load(file)
        for name, row in sorted(rows.items()):
            when = row.get("time")
            photo = Photo(key=f"photobench:{album}/{name}", library=album,
                          taken_at=datetime.fromisoformat(when) if when else None)
            photo.lat, photo.lon = row.get("latitude"), row.get("longitude")
            found.append(photo)
    return found


def teamlib_capture_time(row):
    """A team-library file's capture time as the photo service reads it: the EXIF
    wall clock, else the API's UTC time moved by the EXIF offset, else none."""
    from datetime import datetime, timedelta, timezone

    if row["exif_taken_at"]:
        return datetime.fromisoformat(row["exif_taken_at"])
    if not row["api_taken_at"]:
        return None
    when = datetime.fromisoformat(row["api_taken_at"].replace("Z", "+00:00"))
    match = re.fullmatch(r"([+-])(\d\d):(\d\d)", row["offset"] or "")
    if match:
        sign = 1 if match.group(1) == "+" else -1
        zone = timezone(sign * timedelta(hours=int(match.group(2)), minutes=int(match.group(3))))
        return when.astimezone(zone).replace(tzinfo=None)
    return when.replace(tzinfo=None)


def teamlib_photos(base=None):
    """The team library's stills, one library per person (P<n>), with the capture
    time and location the export recorded (keys teamlib:P<n>/<path>)."""
    from eval import memories_data
    from eval.memories_types import Photo

    # A copy of a photo the library also has as the original (runs/memories/
    # teamlib-duplicates.csv) would count its days twice.
    dropped = memories_signals.teamlib_dropped(base)
    # Times and places estimated where the file has none (runs/memories/teamlib-filled.csv), if there.
    filled = memories_signals.teamlib_filled(base)
    found = []
    for person, row in memories_data.teamlib_rows(base):
        if row["kind"] not in memories_data.TEAMLIB_STILLS or f"teamlib:{person}/{row['relpath']}" in dropped:
            continue
        photo = Photo(key=f"teamlib:{person}/{row['relpath']}", library=person, taken_at=teamlib_capture_time(row))
        # A phone that records 0/0 or no fix reads as NaN; that is no location.
        lat, lon = (float(row[k]) if row[k] else math.nan for k in ("lat", "lon"))
        located = math.isfinite(lat) and math.isfinite(lon) and (lat, lon) != (0.0, 0.0)
        photo.lat, photo.lon = (lat, lon) if located else (None, None)
        if photo.key in filled:
            photo.taken_at, photo.lat, photo.lon = filled[photo.key]
        found.append(photo)
    return found


def main():
    import argparse

    parser = argparse.ArgumentParser(description="R5 trips of every camroll, PhotoBench or team library")
    parser.add_argument("--source", choices=("camroll", "photobench", "teamlib"), default="camroll")
    parser.add_argument("--geonames", default=os.path.join(datasets.ROOT, "geonames"))
    parser.add_argument("--out")
    args = parser.parse_args()
    out = args.out or os.path.join(datasets.ROOT, "runs", "memories", f"{args.source}-trips.json")
    places = memories_signals.load_places(os.path.join(args.geonames, "cities1000.zip"))
    index = memories_signals.PlaceIndex(places)
    destinations = load_destinations(args.geonames, places)
    if args.source == "camroll":
        photos = camroll_photos()
    elif args.source == "photobench":
        photos = photobench_photos(os.path.join(datasets.ROOT, "photobench"))
    else:
        photos = teamlib_photos()
    found = trips(photos, index, destinations, group=destinations)
    for library in found.values():
        for trip in library:
            for destination in trip["destinations"]:
                # The place inside the destination with the most days, by its own Chinese
                # name, else by the destination's.
                destination["local_name"] = destinations.local_name(destination["local"]) or destination["name"]
    os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)
    with open(out, "w", encoding="utf-8", newline="\n") as file:
        json.dump(found, file, ensure_ascii=False, indent=1, default=_json)
    total = sum(len(library) for library in found.values())
    print(f"{total} trips in {sum(bool(library) for library in found.values())} of {len(found)} libraries -> {out}")


if __name__ == "__main__":
    main()
