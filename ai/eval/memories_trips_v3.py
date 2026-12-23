"""R5 trips, second version: Ente's v3 rules with its two open review points fixed (development only).

The first R5 (memories_trips) is Ente's old detector in all but numbers: home
cities from the share of located days, away beyond 10 km, a trip at least 20
photos over at least two days. Ente replaced it in November 2026 because it
"missed many real trips, such as weekends, light trips, road trips and trips
around a move, and showed trips that were really at home" (ente-io/ente PR
#14444). This follows Ente's v3 (rust/crates/photos/src/memories/trips/v3,
commit 81fc8d4c), with these differences:

- A home's share: at least 20% of the located days in its window, as in
  Ente, and also at least MIXED_MIN_SHARE (10%) of all days with a trusted
  capture time, located or not. Ente counts only located days, so where many
  photos have no GPS (43% in our team library) a relative's house can pass
  for home (open review point on PR #14444). Counting all days alone ("all")
  lost real homes of people who rarely photograph home (camroll: 16 libraries
  with a home against 17); the mixed rule keeps Ente's result on camroll
  (same at 5-15%). A day without a location is neither at home nor away.
- Frequent places are counted before the photo-count filter: Ente filters
  visits to 10 photos first, so three light visits and a heavy fourth make the
  fourth a trip (open review point on PR #14444).
- A narrower fallback home. Ente makes the place with the most days home for
  all time when nothing qualifies; for a library holding mostly one journey
  that makes the journey home. Here only a regular place (it already passed
  the span and recurrence tests) holding 10% of all days is promoted. A home
  comes from the member or the NAS (`homes` given to `library_trips`), else
  from the photos; with neither, the library yields "stay" records (some days
  in one place) that a card must not call a trip.
- More than LONG_TRIP_DAYS away with 80% of the located photos in one place
  is a "stay" (living there a while), not a trip.
- Two tiers: 10 to 50 km from home, a different city, is an outing; 50 km and
  more is a trip. Ente has only the second (and "the same urban centre", which
  we approximate by the destination group, a Chinese prefecture-level city).
- Photos without a location inside an away run stay in it, as in the first R5, and
  count towards its photo minimum: one located photo and 14 saved from a chat on the
  same day make a day trip (known; left as it is until the two versions are compared).
- Not ported: stays with relatives (nights near a regular place), shared
  photos, and the urban-centre polygons.

Each record says what it is: {"kind": "trip" | "outing" | "stay", ...} plus
the fields memories_trips._trip writes.

    python -m eval.memories_trips_v3 --source camroll|photobench|teamlib [--out <file>] [--compare]
"""

import collections
import json
import math
import os
from datetime import timedelta

from eval import datasets, memories_signals, memories_trips as v1

HOME_RADIUS_KM = 0.6
HOME_MERGE_RADIUS_KM = 1.5
HOME_WINDOW_DAYS = 182
HOME_MIN_DAYS = 6
HOME_MIN_SPAN_DAYS = 90
HOME_RUN_WINDOW_DAYS = 365
HOME_MIN_RUNS = 3
STAY_GAP_DAYS = 7
HOME_MARGIN_DAYS = 60
RESIDENCE_DAY_SHARE = 0.2
# What a home's share counts against: "all" days with a trusted capture time (ours), "located" days
# only (Ente), or "mixed": located days, but the home also needs MIXED_MIN_SHARE of all days.
SHARE_OF = "mixed"
MIXED_MIN_SHARE = 0.1  # camroll: the same at 0.05-0.15 (2026-12-03)
REGULAR_PLACE_RADIUS_KM = 2.0
OUTING_MIN_KM = 10.0
AWAY_MIN_KM = 50.0
MAX_PHOTO_GAP_DAYS = 3
MAX_PHOTO_GAP_ABROAD_DAYS = 7
DESTINATION_RADIUS_KM = 25.0
FREQUENT_WINDOW_DAYS = 182
FREQUENT_VISITS = 4
LONG_TRIP_DAYS = 30
OVERNIGHT_MIN_PHOTOS = 10
DAY_TRIP_MIN_PHOTOS = 15
MAIN_PLACE_SHARE = 0.05
STAY_MIN_PHOTOS = 10


def km(a, b):
    return memories_signals.haversine_km(a[0], a[1], b[0], b[1])


def cluster(points, radius):
    """Greedy leader clustering in input order (Ente geo.cluster_by_location): [[index, ...]], centres."""
    members, sums = [], []
    for i, point in enumerate(points):
        for c, (lat_sum, lon_sum, n) in enumerate(sums):
            if km(point, (lat_sum / n, lon_sum / n)) <= radius:
                members[c].append(i)
                sums[c] = (lat_sum + point[0], lon_sum + point[1], n + 1)
                break
        else:
            members.append([i])
            sums.append((point[0], point[1], 1))
    return members, [(a / n, b / n) for a, b, n in sums]


def merge_nearby(members, centres, points, radius):
    """Merges clusters whose centres are within `radius`, repeatedly (Ente merge_nearby_clusters)."""
    merged = True
    while merged:
        merged = False
        for a in range(len(members)):
            for b in range(a + 1, len(members)):
                if km(centres[a], centres[b]) <= radius:
                    members[a] += members.pop(b)
                    centres.pop(b)
                    lat = sum(points[i][0] for i in members[a]) / len(members[a])
                    lon = sum(points[i][1] for i in members[a]) / len(members[a])
                    centres[a] = (lat, lon)
                    merged = True
                    break
            if merged:
                break
    return members, centres


def runs(days, gap=STAY_GAP_DAYS):
    """Consecutive runs of sorted dates whose steps are at most `gap` days: [(first, last)]."""
    out = []
    for day in sorted(days):
        if out and (day - out[-1][1]).days <= gap:
            out[-1][1] = day
        else:
            out.append([day, day])
    return [tuple(r) for r in out]


class Home:
    """A place the member lives at or returns to; residence and regular hold (first, last) day intervals."""

    def __init__(self, centre, residence=(), regular=(), given=False):
        self.centre = centre
        self.residence = list(residence)
        self.regular = list(regular)
        self.given = given

    def lives(self, day):
        return any(first <= day <= last for first, last in self.residence)

    def visits(self, day):
        return any(first <= day <= last for first, last in self.regular)

    def nearest_residence_gap(self, day):
        if not self.residence:
            return math.inf
        return min(0 if first <= day <= last else min(abs((day - first).days), abs((day - last).days))
                   for first, last in self.residence)


def detect_homes(located, all_days, share_of=None):
    """Homes from (date, (lat, lon)) of a library's located photos; all_days: every date with a trusted
    capture time (the share's denominator, located or not)."""
    points = [p for _d, p in located]
    if not points:
        return []
    members, centres = cluster(points, HOME_RADIUS_KM)
    members, centres = merge_nearby(members, centres, points, HOME_MERGE_RADIUS_KM)
    share_of = share_of or SHARE_OF
    all_days = sorted(all_days)
    located_days = sorted({d for d, _p in located})
    homes = []
    for group, centre in zip(members, centres, strict=True):
        days = sorted({located[i][0] for i in group})
        day_runs = runs(days)
        residence, regular = [], []
        common = False  # holds MIXED_MIN_SHARE of all days somewhere: may be promoted below
        for d in days:
            lo, hi = d - timedelta(days=HOME_WINDOW_DAYS), d + timedelta(days=HOME_WINDOW_DAYS)
            inside = [x for x in days if lo <= x <= hi]
            if len(inside) < HOME_MIN_DAYS or (inside[-1] - inside[0]).days < HOME_MIN_SPAN_DAYS:
                continue
            near = [r for r in day_runs if r[1] >= d - timedelta(days=HOME_RUN_WINDOW_DAYS)
                    and r[0] <= d + timedelta(days=HOME_RUN_WINDOW_DAYS)]
            if len(near) < HOME_MIN_RUNS and not any((r[1] - r[0]).days >= HOME_MIN_SPAN_DAYS for r in near):
                continue
            every = sum(1 for x in all_days if lo <= x <= hi)
            with_place = sum(1 for x in located_days if lo <= x <= hi)
            common = common or len(inside) >= MIXED_MIN_SHARE * every
            if share_of == "located":
                lives = len(inside) >= RESIDENCE_DAY_SHARE * with_place
            elif share_of == "mixed":
                lives = len(inside) >= RESIDENCE_DAY_SHARE * with_place and len(inside) >= MIXED_MIN_SHARE * every
            else:
                lives = len(inside) >= RESIDENCE_DAY_SHARE * every
            interval = (d - timedelta(days=HOME_MARGIN_DAYS), d + timedelta(days=HOME_MARGIN_DAYS))
            (residence if lives else regular).append(interval)
        if residence or regular:
            home = Home(centre, _union(residence), _union(regular))
            home.days, home.common = len(days), common
            homes.append(home)
    # Nothing a residence: someone who photographs travel far more than home (camroll had such a
    # library). Unlike Ente, which then makes the place with the most days home for all time, only a
    # place that already keeps coming back (a regular place, past the span and run tests) and holds
    # MIXED_MIN_SHARE of all days is promoted: a library of one journey still has no home, and nor
    # does one whose home photos have no location while a relative's house has (it fails the share).
    common = [h for h in homes if h.common]
    if common and not any(h.residence for h in homes):
        promoted = max(common, key=lambda h: h.days)
        promoted.residence, promoted.regular = promoted.regular, []
    return homes


def _union(intervals):
    out = []
    for first, last in sorted(intervals):
        if out and first <= out[-1][1]:
            out[-1][1] = max(out[-1][1], last)
        else:
            out.append([first, last])
    return [tuple(i) for i in out]


def residences(homes, day):
    """The homes the member lives at on `day`: those whose residence covers it, else the one nearest in time."""
    living = [h for h in homes if h.given or h.lives(day)]
    if living:
        return living
    with_residence = [h for h in homes if h.residence]
    if not with_residence:
        return []
    return [min(with_residence, key=lambda h: h.nearest_residence_gap(day))]


def state(photo, homes, group_of):
    """"home", "outing", "away", None (no location) or "unknown" (no home known that day)."""
    if photo.lat is None:
        return None
    day = photo.taken_at.date()
    here = (photo.lat, photo.lon)
    live = residences(homes, day)
    if not live:
        return "unknown"
    nearest = min(km(here, h.centre) for h in live)
    if any(h.visits(day) and km(here, h.centre) < REGULAR_PLACE_RADIUS_KM for h in homes):
        return "home"
    if nearest < OUTING_MIN_KM:
        return "home"
    city = group_of(here) if group_of is not None else None  # None: no city known, so not the home's
    same_city = city is not None and any(city == group_of(h.centre) for h in live)
    if nearest < AWAY_MIN_KM:
        return "home" if same_city else "outing"
    return "home" if same_city else "away"


def away_runs(timed, homes, group_of, countries, home_countries, kinds=("away",)):
    """Runs of photos whose located members are in one of `kinds`; unlocated photos inside a run stay."""
    out, run, last_away, previous_country = [], [], None, None
    for photo in timed:
        if run:
            gap = (photo.taken_at.date() - run[-1].taken_at.date()).days
            abroad = previous_country is not None and previous_country not in home_countries
            if gap > (MAX_PHOTO_GAP_ABROAD_DAYS if abroad else MAX_PHOTO_GAP_DAYS):
                if last_away is not None:
                    out.append(run[: last_away + 1])
                run, last_away = [], None
        s = state(photo, homes, group_of)
        if s in kinds:
            run.append(photo)
            last_away = len(run) - 1
            previous_country = countries.get(photo.key, previous_country)
        elif s is None:
            if run:
                run.append(photo)
        else:
            if last_away is not None:
                out.append(run[: last_away + 1])
            run, last_away = [], None
    if last_away is not None:
        out.append(run[: last_away + 1])
    return out


def centre_of(run):
    located = [(p.lat, p.lon) for p in run if p.lat is not None]
    return (sum(a for a, _ in located) / len(located), sum(b for _, b in located) / len(located))


def frequent(visits):
    """Indices of visits with at least FREQUENT_VISITS visits to their place, themselves among them,
    from FREQUENT_WINDOW_DAYS before to as many after, as in Ente: those visits may lie up to twice
    the window apart. Counted over every visit before any photo-count filter."""
    if not visits:
        return set()
    centres = [centre_of(v) for v in visits]
    members, _ = cluster(centres, DESTINATION_RADIUS_KM)
    out = set()
    for group in members:
        starts = {i: visits[i][0].taken_at.date() for i in group}
        for i in group:
            near = [j for j in group if abs((starts[j] - starts[i]).days) <= FREQUENT_WINDOW_DAYS]
            if len(near) >= FREQUENT_VISITS:
                out.add(i)
    return out


def is_trip(run):
    first, last = run[0].taken_at.date(), run[-1].taken_at.date()
    return len(run) >= (OVERNIGHT_MIN_PHOTOS if last > first else DAY_TRIP_MIN_PHOTOS)


def without_stray_ends(run):
    """Drops first and last photos away from the run's main places while they hold under MAIN_PLACE_SHARE."""
    located = [p for p in run if p.lat is not None]
    if len(located) < 2:
        return run
    members, _ = cluster([(p.lat, p.lon) for p in located], DESTINATION_RADIUS_KM)
    main = set()
    for group in members:
        if len(group) >= MAIN_PLACE_SHARE * len(located):
            main.update(located[i].key for i in group)
    budget = MAIN_PLACE_SHARE * len(run)
    start = 0
    while start < len(run) and run[start].lat is not None and run[start].key not in main and start + 1 < budget:
        start += 1
    end = len(run)
    while end > start and run[end - 1].lat is not None and run[end - 1].key not in main and (len(run) - end) + 1 < budget:
        end -= 1
    return run[start:end]


def library_trips(photos, index, names=None, group=None, homes=None):
    """Records of one library's photos. `homes`: [(lat, lon)] the member or the NAS gives, used at all times."""
    timed = sorted((p for p in photos if p.taken_at is not None), key=lambda p: (p.taken_at, p.key))
    located, place_of, countries = {}, {}, {}
    for photo in timed:
        if photo.lat is None:
            continue
        place, place_km = index.nearest(photo.lat, photo.lon)
        if place is None:
            continue
        located[photo.key] = (place, place_km)
        place_of[photo.key] = place
        countries[photo.key] = place.country
    all_days = {p.taken_at.date() for p in timed}
    detected = detect_homes([(p.taken_at.date(), (p.lat, p.lon)) for p in timed if p.key in located], all_days)
    given = [Home(centre, given=True) for centre in (homes or [])]
    every_home = given + detected

    def group_of(point):
        """The city of a point; None where there is none, or only its province or state is named:
        that is too large to call one city (as in v1.trip_places)."""
        place, _ = index.nearest(point[0], point[1])
        if place is None:
            return None
        key = group(place) if group else place.id
        return None if v1.level(key) == "admin1" else key

    home_countries = set()
    for h in every_home:
        place, _ = index.nearest(*h.centre)
        if place is not None:
            home_countries.add(place.country)
    names = {} if names is None else names
    records = []
    if not any(h.given or h.residence for h in every_home):
        # No home known (a regular place alone is not one: residences() gives nothing
        # and every photo would be "unknown"): some days in one place, never called a trip.
        records += [_record("stay", run, located, index, [], names, group) for run in _located_runs(timed, located)
                    if len(run) >= STAY_MIN_PHOTOS and run[-1].taken_at.date() > run[0].taken_at.date()]
        return records, every_home
    for kind, kinds in (("trip", ("away",)), ("outing", ("outing",))):
        visits = away_runs(timed, every_home, group_of, countries, home_countries, kinds)
        busy = frequent(visits)
        for i, run in enumerate(visits):
            if i in busy or len(run) < OVERNIGHT_MIN_PHOTOS:
                continue
            for leg in _country_legs(run, countries):
                leg = without_stray_ends(leg)
                if leg and is_trip(leg):
                    home_places = [index.nearest(*h.centre)[0] for h in residences(every_home, leg[0].taken_at.date())]
                    # Over a month, nearly all of it in one place: living there a while, not a trip.
                    leg_kind = "stay" if kind == "trip" and _settled(leg) else kind
                    records.append(_record(leg_kind, leg, located, index, [p for p in home_places if p], names, group))
    records.sort(key=lambda r: r["start"])
    return records, every_home


SETTLED_SHARE = 0.8


def _settled(run):
    """Away longer than LONG_TRIP_DAYS with SETTLED_SHARE of the located photos within one destination."""
    if (run[-1].taken_at.date() - run[0].taken_at.date()).days <= LONG_TRIP_DAYS:
        return False
    located = [(p.lat, p.lon) for p in run if p.lat is not None]
    if not located:
        return False
    members, _ = cluster(located, DESTINATION_RADIUS_KM)
    return max(len(m) for m in members) >= SETTLED_SHARE * len(located)


def _located_runs(timed, located):
    """Runs of photos from one with a location to the last with one; those without inside a run stay."""
    out, run = [], []

    def close():
        while run and run[-1].key not in located:
            run.pop()
        if run:
            out.append(list(run))
        run.clear()

    for photo in timed:
        if run and (photo.taken_at.date() - run[-1].taken_at.date()).days > MAX_PHOTO_GAP_DAYS:
            close()
        if photo.key in located or run:
            run.append(photo)
    close()
    return out


def _country_legs(run, countries):
    if (run[-1].taken_at.date() - run[0].taken_at.date()).days <= LONG_TRIP_DAYS:
        return [run]
    legs, current = [], None
    for photo in run:
        country = countries.get(photo.key, current)
        if not legs or country != current:
            legs.append([photo])
            current = country
        else:
            legs[-1].append(photo)
    merged = []
    for leg in legs:
        if merged and len(leg) < OVERNIGHT_MIN_PHOTOS:
            merged[-1] += leg
        else:
            merged.append(leg)
    if len(merged) > 1 and len(merged[0]) < OVERNIGHT_MIN_PHOTOS:
        merged[1] = merged[0] + merged[1]
        merged.pop(0)
    return merged


def _record(kind, members, located, index, home_places, names, group):
    destination_of, local_of, countries = v1.trip_places(members, located, index, home_places, names,
                                                         group or v1.prefecture)
    start, end = members[0].taken_at, members[-1].taken_at
    record = v1._trip(members, start, end, (end.date() - start.date()).days + 1, destination_of, names,
                      local_of, countries)
    record["kind"] = kind
    return record


def compare(old, new):
    """Per library: old trips, new trips by kind, and days shared."""
    out = {}
    for library in sorted(set(old) | set(new)):
        old_days = {d for t in old.get(library, []) for d in _days(t)}
        new_trips = [t for t in new.get(library, []) if t["kind"] == "trip"]
        new_days = {d for t in new_trips for d in _days(t)}
        kinds = collections.Counter(t["kind"] for t in new.get(library, []))
        out[library] = {"old_trips": len(old.get(library, [])), "new": dict(kinds),
                        "old_days": len(old_days), "new_trip_days": len(new_days),
                        "shared_days": len(old_days & new_days)}
    return out


def _days(trip):
    start, end = trip["start"].date(), trip["end"].date()
    return {start + timedelta(days=i) for i in range((end - start).days + 1)}


def main():
    import argparse

    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--source", choices=("camroll", "photobench", "teamlib"), default="camroll")
    parser.add_argument("--geonames", default=os.path.join(datasets.ROOT, "geonames"))
    parser.add_argument("--out")
    args = parser.parse_args()
    out = args.out or os.path.join(datasets.ROOT, "runs", "memories", f"{args.source}-trips-v3.json")
    places = memories_signals.load_places(os.path.join(args.geonames, "cities1000.zip"))
    index = memories_signals.PlaceIndex(places)
    destinations = v1.load_destinations(args.geonames, places)
    if args.source == "camroll":
        photos = v1.camroll_photos()
    elif args.source == "photobench":
        photos = v1.placed(memories_signals.photobench_photos())
    else:
        photos = v1.placed(memories_signals.teamlib_photos())
    by_library = collections.defaultdict(list)
    for photo in photos:
        by_library[photo.library].append(photo)
    new, homes_found = {}, {}
    for library, members in sorted(by_library.items()):
        new[library], homes = library_trips(members, index, destinations, group=destinations)
        homes_found[library] = len(homes)
    old = v1.trips(photos, index, destinations, group=destinations)
    report = compare(old, new)
    for library in report:
        report[library]["homes"] = homes_found.get(library, 0)
    os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)
    with open(out, "w", encoding="utf-8", newline="\n") as file:
        json.dump(new, file, ensure_ascii=False, indent=1, default=v1._json)
    totals = collections.Counter()
    for row in report.values():
        totals["old_trips"] += row["old_trips"]
        for kind, n in row["new"].items():
            totals[f"new_{kind}"] += n
        totals["old_days"] += row["old_days"]
        totals["new_trip_days"] += row["new_trip_days"]
        totals["shared_days"] += row["shared_days"]
        totals["libraries_with_old"] += bool(row["old_trips"])
        totals["libraries_with_new_trip"] += bool(row["new"].get("trip"))
    print(json.dumps({"libraries": len(report), "totals": dict(totals), "per_library": report}, ensure_ascii=False, indent=1))


if __name__ == "__main__":
    main()
