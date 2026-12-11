"""Scan a stretch of YFCC100M's SQLite file for users whose photo streams hold trips
(development only).

R5 and the trip titles need more libraries with trips than camroll-yfcc20 has.
YFCC100M's metadata is one SQLite file in the public bucket (memories_yfcc.URL,
65,644,027,904 bytes, 1,024-byte pages, no index but the rowid). A user's
photos are spread over the whole table, so complete streams need a sequential
read: this reads one contiguous byte range in large chunks, finds every table
leaf page in it (first byte 13: an overflow or free-list page starts with a
page number, whose high byte is at most 3 in a file of 64 million pages), and
keeps each photo's id, owner, capture time, location, licence and the parts of
its image URL. A row whose overflow pages fall outside the range is counted as
missing. The user agreed (2026-11-19) to a 1 GB trial before anything larger.

    python -m eval.memories_yfcc_scan scan --offset 40000000000 --length 1073741824
    python -m eval.memories_yfcc_scan users [--geonames <dir>]
"""

import argparse
import collections
import concurrent.futures
import csv
import json
import os
import struct
import time
from dataclasses import dataclass
from datetime import datetime

from eval import datasets, memories_yfcc

PAGE = 1024
CHUNK = 32 * 1024 * 1024
CONNECTIONS = 8
TRIAL_BYTES = 1024 ** 3  # the user, 2026-11-19: "先试 1 GB 再报"
FIELDS = ("photoid", "uid", "datetaken", "latitude", "longitude", "accuracy", "license", "serverid", "farmid",
          "secret", "ext")
WANTED = 23  # every column: the URL parts and the photo / video marker come last


def out_dir(base=None):
    return os.path.join(base or datasets.ROOT, "yfcc-trips")


class Chunk:
    """Pages of one downloaded byte range, addressed by page number; usable
    bytes per page as the file header says (no reserved bytes here)."""

    def __init__(self, first_page, data, usable=PAGE):
        self.first = first_page
        self.data = data
        self.usable = usable
        self.count = len(data) // PAGE

    def page(self, number):
        index = number - self.first
        if not 0 <= index < self.count:
            raise KeyError(number)
        return self.data[index * PAGE:(index + 1) * PAGE]

    def drop(self, number):
        pass


def leaf_rows(chunk):
    """(rows, missing): every table leaf row in the chunk as a dict of the
    columns, and the number whose overflow chain leaves the chunk."""
    rows, missing = [], 0
    for index in range(chunk.count):
        number = chunk.first + index
        data = chunk.page(number)
        if data[0] != 13:
            continue
        try:
            _kind, pointers, _right = memories_yfcc.btree_header(data, number)
        except struct.error:
            continue
        for pointer in pointers:
            try:
                payload, offset = memories_yfcc.varint(data, pointer)
                rowid, offset = memories_yfcc.varint(data, offset)
                # A damaged length: an overflow chain cannot hold more than the chunk, and
                # following one that claims to would only grow until memory runs out.
                if payload > chunk.count * chunk.usable:
                    raise ValueError(f"page {number}: a {payload}-byte cell in a {len(chunk.data)}-byte chunk")
                blob = memories_yfcc.read_payload(chunk, data, offset, payload, payload)
                values = memories_yfcc.record(blob)
            except (KeyError, IndexError, ValueError, struct.error):
                missing += 1
                continue
            if len(values) < WANTED:
                missing += 1
                continue
            values[0] = rowid
            rows.append(dict(zip(COLUMNS, values, strict=False)))
    return rows, missing


COLUMNS = (*memories_yfcc.COLUMNS, "pageurl", "downloadurl", "licensename", "licenseurl", "serverid", "farmid", "secret", "secretoriginal", "ext", "marker")


def compact(row):
    """The kept columns of a photo row; None for a video."""
    if row.get("marker") not in (0, None):
        return None
    return {"photoid": row["photoid"], "uid": row["uid"], "datetaken": row["datetaken"] or "",
            "latitude": row["latitude"] or "", "longitude": row["longitude"] or "",
            "accuracy": row["accuracy"] if row["accuracy"] is not None else "",
            "license": row["licensename"] or "", "serverid": row["serverid"] or "", "farmid": row["farmid"] or "",
            "secret": row["secret"] or "", "ext": row["ext"] or ""}


def scan(offset, length, read_range=None, chunk=CHUNK, connections=CONNECTIONS, base=None, limit=TRIAL_BYTES):
    """Reads [offset, offset + length) in chunks and appends the photo rows to
    yfcc-trips/scan.csv; returns a summary. Chunks start on page boundaries."""
    if length > limit:
        raise ValueError(f"{length} bytes is over the agreed {limit}")
    read_range = read_range or memories_yfcc.http_range(timeout=120)
    offset -= offset % PAGE
    starts = list(range(offset, offset + length, chunk))
    folder = out_dir(base)
    os.makedirs(folder, exist_ok=True)
    path = os.path.join(folder, "scan.csv")
    new = not os.path.isfile(path)
    summary = collections.Counter()
    began = time.monotonic()

    def fetch(start):
        size = min(chunk, offset + length - start)
        return start, read_range(start, size)

    with open(path, "a", encoding="utf-8", newline="") as file, \
            concurrent.futures.ThreadPoolExecutor(connections) as pool:
        writer = csv.DictWriter(file, FIELDS)
        if new:
            writer.writeheader()
        for start, data in pool.map(fetch, starts):
            rows, missing = leaf_rows(Chunk(start // PAGE + 1, data))
            summary["bytes"] += len(data)
            summary["rows"] += len(rows)
            summary["missing"] += missing
            for row in rows:
                kept = compact(row)
                if kept is None:
                    summary["videos"] += 1
                    continue
                writer.writerow(kept)
                summary["photos"] += 1
                summary["min_id"] = min(summary["min_id"] or row["photoid"], row["photoid"])
                summary["max_id"] = max(summary["max_id"], row["photoid"])
            file.flush()
            print(f"{summary['bytes'] / 2**20:.0f} MiB, {summary['photos']} photos, {summary['missing']} missing, "
                  f"{summary['bytes'] / 2**20 / (time.monotonic() - began):.2f} MiB/s", flush=True)
    summary["seconds"] = round(time.monotonic() - began)
    summary["offset"], summary["length"] = offset, length
    return dict(summary)


@dataclass
class Photo:
    key: str
    library: str
    taken_at: datetime | None
    lat: float | None
    lon: float | None


def read_scan(path):
    """{uid: [Photo]} from scan.csv."""
    from eval import memories_data
    by_user = collections.defaultdict(list)
    with open(path, encoding="utf-8", newline="") as file:
        for row in csv.DictReader(file):
            lat, lon = memories_yfcc.number(row["latitude"]), memories_yfcc.number(row["longitude"])
            located = lat is not None and lon is not None and not (lat == 0 and lon == 0)
            by_user[row["uid"]].append(Photo(f"yfcc:{row['uid']}/{row['photoid']}", row["uid"],
                                             memories_data.parse_time(row["datetaken"]),
                                             lat if located else None, lon if located else None))
    return by_user


def users(path, geonames, exclude=(), min_photos=200, max_photos=3000, min_timed=0.9, min_located=0.5):
    """Per user in the scan: photos, shares with a capture time and a location,
    and R5's trips for those that pass the camroll-like filters."""
    from eval import memories_signals, memories_trips
    by_user = read_scan(path)
    stats, picked = [], {}
    for uid, photos in by_user.items():
        n = len(photos)
        timed = sum(p.taken_at is not None for p in photos) / n
        located = sum(p.lat is not None for p in photos) / n
        stats.append({"uid": uid, "photos": n, "timed": round(timed, 3), "located": round(located, 3)})
        if uid.replace("@", "_") not in exclude and min_photos <= n <= max_photos and timed >= min_timed \
                and located >= min_located:
            picked[uid] = photos
    index = memories_signals.PlaceIndex(memories_signals.load_places(os.path.join(geonames, "cities1000.zip")))
    found = memories_trips.trips([p for photos in picked.values() for p in photos], index)
    out = {"users_seen": len(by_user), "photos_seen": sum(len(v) for v in by_user.values()),
           "candidates": len(picked), "with_trips": sum(bool(v) for v in found.values()),
           "trips": sum(len(v) for v in found.values()),
           "per_user": sorted(({"uid": uid, "photos": len(picked[uid]), "trips": len(found.get(uid, [])),
                                "trip_photos": sum(len(t["photos"]) for t in found.get(uid, []))}
                               for uid in picked), key=lambda r: -r["trips"])}
    out["photos_of_users_with_trips"] = sum(r["photos"] for r in out["per_user"] if r["trips"])
    out["size_distribution"] = dict(collections.Counter(
        "<50" if s["photos"] < 50 else "50-199" if s["photos"] < 200 else "200-3000" if s["photos"] <= 3000
        else ">3000" for s in stats))
    return out


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="command", required=True)
    sc = sub.add_parser("scan")
    sc.add_argument("--offset", type=int, required=True)
    sc.add_argument("--length", type=int, default=TRIAL_BYTES)
    us = sub.add_parser("users")
    us.add_argument("--geonames", default=os.path.join(datasets.ROOT, "geonames"))
    us.add_argument("--out", default=os.path.join(out_dir(), "users.json"))
    args = parser.parse_args()
    if args.command == "scan":
        print(json.dumps(scan(args.offset, args.length), indent=1))
        return
    from eval import memories_data
    exclude = set(memories_data.users())
    result = users(os.path.join(out_dir(), "scan.csv"), args.geonames, exclude)
    with open(args.out, "w", encoding="utf-8", newline="\n") as file:
        json.dump(result, file, ensure_ascii=False, indent=1)
    print(json.dumps({k: v for k, v in result.items() if k != "per_user"}, indent=1))
    print(json.dumps(result["per_user"][:15], indent=1))


if __name__ == "__main__":
    main()
