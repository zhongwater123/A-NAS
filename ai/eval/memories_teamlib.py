"""The team library's copies of one photo, found by content (development only).

A colleague may upload the same photo twice: the camera's original, with its
EXIF, GPS and camera model, and a copy saved from a chat app, which carries
the time it was saved and nothing else. The copy's time is wrong, so copies
are found by what they show, not by when: within one person's library, two
stills whose image vectors have a cosine of at least COPY_COSINE are one
photo. Of each group the one kept has GPS, then a camera model, then the
larger file, then the first path; the others are written to
runs/memories/teamlib-duplicates.csv (dropped key, kept key, cosine) for the
signals, trips and pipeline to leave out.

Bursts are not copies: S2 stacks photos 30 seconds apart at 0.97 and keeps
one of them; here the bar is higher and time plays no part, so a burst's
frames, which differ a little, mostly stay.

    python -m eval.memories_teamlib duplicates --model-dir <cache> [--out <csv>]
"""

import argparse
import csv
import math
import os
import re
from collections import Counter
from datetime import UTC, datetime, timedelta

import numpy as np
from PIL import Image

from eval import datasets, memories_data

COPY_COSINE = 0.98
DUPLICATES = os.path.join(datasets.ROOT, "runs", "memories", "teamlib-duplicates.csv")


def rank(row):
    """Sort key: the copy to keep sorts first."""
    return (not row["lat"], not row["camera"], -int(row["size"] or 0), row["relpath"])


def duplicates(vectors, rows_by_person, cosine=COPY_COSINE):
    """[(dropped key, kept key, cosine)] for every person's library."""
    found = []
    for person, rows in sorted(rows_by_person.items()):
        rows = [row for row in rows if f"teamlib:{person}/{row['relpath']}" in vectors]
        rows.sort(key=rank)
        keys = [f"teamlib:{person}/{row['relpath']}" for row in rows]
        if len(keys) < 2:
            continue
        matrix = np.stack([vectors[key] for key in keys])
        similarity = matrix @ matrix.T
        kept_of = {}
        for i in range(len(keys)):
            if i in kept_of:
                continue
            for j in range(i + 1, len(keys)):
                if j not in kept_of and similarity[i, j] >= cosine:
                    kept_of[j] = i
                    found.append((keys[j], keys[i], round(float(similarity[i, j]), 4)))
    return found


# --- Filling a missing capture time or location -------------------------------------------------------------------
#
# Measured on the team library (2026-12-03, leave-one-out over photos that have both):
# - a photo's nearest photo by time, when it is located and at most 2 hours away, puts it
#   within 25 km 99% of the time (450 cases);
# - a photo's nearest photo by content at cosine >= 0.9 gives the day right 95% of the
#   time and the place within 25 km 96% -- but only because such a neighbour is nearly
#   always the same moment: with every photo within 12 hours left out, it is right about
#   the day 19% and the place 36% of the time. Content alone dates or places a near copy
#   (an edited or re-saved original), not a scene.
# So the fill takes, in order: the GPS date stamp, a date in the file name, a near copy
# (cosine >= NEAR_COPY) of a dated photo, and an iPhone IMG_<n> between two dated IMG_<n>
# at most a day apart; and for places, a located photo at most NEIGHBOUR_HOURS away, then
# a near copy. Everything else stays unknown: the upload time is not a capture time.
NEAR_COPY = 0.9
NEIGHBOUR_HOURS = 2.0
SEQUENCE_SPAN_HOURS = 24.0
FILLED = os.path.join(datasets.ROOT, "runs", "memories", "teamlib-filled.csv")
_NAME_TIME = re.compile(r"(?:IMG|VID|PXL|MVIMG)_?((?:19|20)\d{6})_?(\d{6})", re.IGNORECASE)
_IPHONE = re.compile(r"IMG_(\d{4})\.", re.IGNORECASE)


def iphone_time(number, by_number):
    """A capture time for IMG_<number> between its dated neighbours by file number,
    interpolated by number; None unless the later number was taken after the earlier
    one and within SEQUENCE_SPAN_HOURS (numbers reset, wrap and differ between phones)."""
    lower = max((n for n in by_number if n < number), default=None)
    upper = min((n for n in by_number if n > number), default=None)
    if lower is None or upper is None:
        return None
    span = by_number[upper] - by_number[lower]
    if not 0 <= span.total_seconds() <= SEQUENCE_SPAN_HOURS * 3600:
        return None
    return by_number[lower] + span * ((number - lower) / (upper - lower))


def gps_time(path):
    """The UTC time of a GPS fix the file records (date stamp plus time stamp), or None."""
    try:
        with Image.open(path) as image:
            gps = image.getexif().get_ifd(0x8825)
    except (OSError, ValueError):
        return None
    stamp, clock = gps.get(29), gps.get(7)
    if not stamp or not clock:
        return None
    # A phone without a fix often writes 0/0, which Pillow reads as NaN or as a division
    # by zero: either is no time, not a reason to stop the fill.
    try:
        day = datetime.strptime(str(stamp).strip(), "%Y:%m:%d")
        hours, minutes, seconds = (float(part) for part in clock)
        if not all(math.isfinite(part) for part in (hours, minutes, seconds)):
            return None
        return (day + timedelta(hours=hours, minutes=minutes, seconds=seconds)).replace(tzinfo=UTC)
    except (ValueError, TypeError, ZeroDivisionError, OverflowError):
        return None


def name_time(name):
    """The wall clock an Android or Pixel camera writes into a file name, or None."""
    match = _NAME_TIME.search(name)
    if not match:
        return None
    try:
        return datetime.strptime(match.group(1) + match.group(2), "%Y%m%d%H%M%S")
    except ValueError:
        return None


def fill(vectors, rows_by_person, root, dropped=frozenset()):
    """{key: (taken_at, time source, lat, lon, place source)} for every still; a source is
    "file" for what the export read, a rule name for a fill, "" for still unknown."""
    from eval import memories_signals

    out = {}
    for person, rows in sorted(rows_by_person.items()):
        items = []
        for row in rows:
            key = f"teamlib:{person}/{row['relpath']}"
            if key in dropped or key not in vectors:
                continue
            located = (float(row["lat"]), float(row["lon"])) if row["lat"] and row["lon"] else None
            taken_at = memories_signals.teamlib_capture_time(row)
            items.append({"key": key, "row": row, "t": taken_at, "ts": "file" if taken_at else "",
                          "l": located, "ls": "file" if located else ""})
        dated = [x for x in items if x["t"]]
        by_number = {int(m.group(1)): x["t"] for x in dated if (m := _IPHONE.match(x["row"]["original_name"]))}
        common = _common_offset(rows)
        dated_matrix = np.stack([vectors[x["key"]] for x in dated]) if dated else None
        for x in items:
            if x["t"]:
                continue
            path = os.path.join(root, person, *x["row"]["relpath"].split("/"))
            if (when := gps_time(path)) is not None:
                # The GPS clock is UTC: this photo's own offset, or the library's most common one.
                offset = _offset(x["row"])
                x["t"], x["ts"] = (when + (common if offset is None else offset)).replace(tzinfo=None), "gps_date"
            elif (when := name_time(x["row"]["original_name"])) is not None:
                x["t"], x["ts"] = when, "file_name"
            elif dated_matrix is not None and (cos := dated_matrix @ vectors[x["key"]]).max() >= NEAR_COPY:
                x["t"], x["ts"] = dated[int(cos.argmax())]["t"], "near_copy"
            elif (m := _IPHONE.match(x["row"]["original_name"])) and \
                    (when := iphone_time(int(m.group(1)), by_number)) is not None:
                x["t"], x["ts"] = when, "iphone_sequence"
        located = [x for x in items if x["t"] and x["l"]]
        if located:
            times = np.array([x["t"].timestamp() for x in located])
            located_matrix = np.stack([vectors[x["key"]] for x in located])
            for x in items:
                if x["l"] or not x["t"]:
                    continue
                gap = np.abs(times - x["t"].timestamp())
                nearest = int(gap.argmin())
                if gap[nearest] <= NEIGHBOUR_HOURS * 3600:
                    x["l"], x["ls"] = located[nearest]["l"], "time_neighbour"
                    continue
                cos = located_matrix @ vectors[x["key"]]
                if cos.max() >= 0.95:
                    x["l"], x["ls"] = located[int(cos.argmax())]["l"], "near_copy"
        for x in items:
            lat, lon = x["l"] if x["l"] else (None, None)
            out[x["key"]] = (x["t"], x["ts"], lat, lon, x["ls"])
    return out


def _offset(row):
    """The EXIF offset a photo records, as a timedelta; None when it records none."""
    match = re.fullmatch(r"([+-])(\d\d):(\d\d)", row.get("offset") or "")
    if not match:
        return None
    return (1 if match.group(1) == "+" else -1) * timedelta(hours=int(match.group(2)), minutes=int(match.group(3)))


def _common_offset(rows):
    """The library's most common EXIF offset as a timedelta (UTC+8 if none is recorded)."""
    counts = Counter(offset for row in rows if (offset := _offset(row)) is not None)
    return counts.most_common(1)[0][0] if counts else timedelta(hours=8)


def read_filled(path=FILLED):
    """{key: (taken_at or None, time source, lat, lon, place source)}; empty without the file."""
    if not os.path.exists(path):
        return {}
    found = {}
    with open(path, encoding="utf-8", newline="") as file:
        for row in csv.DictReader(file):
            when = datetime.fromisoformat(row["taken_at"]) if row["taken_at"] else None
            lat = float(row["lat"]) if row["lat"] else None
            lon = float(row["lon"]) if row["lon"] else None
            found[row["key"]] = (when, row["time_source"], lat, lon, row["place_source"])
    return found


def read_dropped(path=DUPLICATES):
    """Keys the duplicates file drops; none when there is no file."""
    if not os.path.exists(path):
        return set()
    with open(path, encoding="utf-8", newline="") as file:
        return {row["dropped"] for row in csv.DictReader(file)}


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="command", required=True)
    run = sub.add_parser("duplicates", help="write the copies to leave out")
    run.add_argument("--model-dir", required=True)
    run.add_argument("--cosine", type=float, default=COPY_COSINE)
    run.add_argument("--out", default=DUPLICATES)
    gaps = sub.add_parser("fill", help="estimate missing capture times and locations")
    gaps.add_argument("--model-dir", required=True)
    gaps.add_argument("--out", default=FILLED)
    args = parser.parse_args()
    vectors = memories_data.cached_vectors(args.model_dir, "teamlib")
    rows_by_person = {}
    for person, row in memories_data.teamlib_rows():
        if row["kind"] in memories_data.TEAMLIB_STILLS:
            rows_by_person.setdefault(person, []).append(row)
    if args.command == "fill":
        filled = fill(vectors, rows_by_person, os.path.join(datasets.ROOT, "teamlib"), read_dropped())
        os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
        with open(args.out, "w", encoding="utf-8", newline="") as file:
            writer = csv.writer(file, lineterminator="\n")
            writer.writerow(["key", "taken_at", "time_source", "lat", "lon", "place_source"])
            for key, (when, ts, lat, lon, ls) in sorted(filled.items()):
                writer.writerow([key, when.isoformat(sep=" ") if when else "", ts, "" if lat is None else lat,
                                 "" if lon is None else lon, ls])
        times = Counter(v[1] or "unknown" for v in filled.values())
        places = Counter(v[4] or ("unknown" if v[0] else "unknown (no time)") for v in filled.values())
        print(f"{len(filled)} stills; time {dict(times)}; place {dict(places)} -> {args.out}")
        return
    missing = sum(f"teamlib:{p}/{r['relpath']}" not in vectors for p, rows in rows_by_person.items() for r in rows)
    found = duplicates(vectors, rows_by_person, args.cosine)
    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    with open(args.out, "w", encoding="utf-8", newline="") as file:
        writer = csv.writer(file, lineterminator="\n")
        writer.writerow(["dropped", "kept", "cosine"])
        writer.writerows(found)
    per = {}
    for dropped, _kept, _cos in found:
        person = dropped.split(":", 1)[1].split("/", 1)[0]
        per[person] = per.get(person, 0) + 1
    print(f"{len(found)} copies dropped {dict(sorted(per.items()))}; {missing} stills without a vector -> {args.out}")


if __name__ == "__main__":
    main()
