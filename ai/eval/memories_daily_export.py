"""Writes the daily pass's shared test case for the photo service (development only).

The photo service runs the daily memories pass in Go (internal/photos/memories,
docs/architecture/photo-memories.md#每天一遍); this writes one synthetic library
(memories_synth, made-up home and places) and what the experiment's pipeline makes
of it: its S2 stacks, R5 trips, standing stories and, day by day for a year, the
stories it shows, with the rules that passed E2 and R3/R4 on. The Go tests read
the same file and must choose the same stories.

    python -m eval.memories_daily_export [--out internal/photos/memories/testdata/daily.json.gz]

Vectors are projected to DIMS dimensions to keep the file small; both sides read
the projected float32 values, so the comparison is unaffected.
"""

import argparse
import base64
import gzip
import json
import math
import os

import numpy as np

from eval import (
    memories_layout as layout,
    memories_pipeline as pipeline,
    memories_recall as recall,
    memories_select as select,
    memories_signals as signals,
    memories_synth as synth,
    memories_trips as trips,
)

PHOTOS, SEED, YEARS, FIRST_YEAR, DIMS = 1800, 5, 3, 2021, 64
THEME_SHARE = 0.15
THEMES = recall.THEMES[:2]
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "internal", "photos", "memories",
                   "testdata", "daily.json.gz")


def library():
    """(photos, places): the synthetic library, importance from the stand-in head,
    vectors projected, labels drawn; one made-up place at home and at each trip."""
    photos, _stacks, given = synth.library(PHOTOS, seed=SEED, years=YEARS, first_year=FIRST_YEAR)
    pipeline.add_importance(photos, synth.head(SEED))
    rng = np.random.default_rng(SEED + 1)
    projection = rng.normal(size=(synth.DIM, DIMS))
    for p in photos:
        v = p.vector.astype(np.float64) @ projection
        p.vector = (v / np.linalg.norm(v)).astype(np.float32)
        p.labels = frozenset({str(rng.choice(THEMES))}) if rng.random() < THEME_SHARE else frozenset()
        # S4 as the signal table holds it (the photo service reads it from the blinks).
        p.signals.update(signals.s4(p.faces))
    found = [signals.Place(id=1, name="home", lat=synth.HOME[0], lon=synth.HOME[1], country="ZZ", admin1="01",
                           admin2="", feature="PPLA", population=1_000_000)]
    by_key = {p.key: p for p in photos}
    for i, trip in enumerate(given):
        located = [by_key[k] for k in trip["photos"]]
        lat = float(np.median([p.lat for p in located]))
        lon = float(np.median([p.lon for p in located]))
        found.append(signals.Place(id=100 + i, name=f"place{i}", lat=round(lat, 5), lon=round(lon, 5), country="ZZ",
                                   admin1="02", admin2="", feature="PPL", population=10_000))
    return photos, found


def tsv(found):
    rows = ["\t".join(("id", "lat", "lon", "country", "feature", "population", "parent", "destination",
                       "destination_name", "display_name"))]
    rows.extend("\t".join((str(p.id), f"{p.lat:.5f}", f"{p.lon:.5f}", p.country, p.feature, str(p.population), "",
                           str(p.id), p.name, p.name)) for p in found)
    return "\n".join(rows) + "\n"


def photo_record(p):
    return {"key": p.key, "takenAt": p.taken_at.isoformat(timespec="microseconds"), "width": p.width,
            "height": p.height, "lat": p.lat, "lon": p.lon, "phash": f"{p.phash:016x}", "labels": sorted(p.labels),
            "importance": p.signals["importance"], "sharpness": p.signals["sharpness_tiles"],
            "clippedHigh": p.signals["clipped_high"], "clippedLow": p.signals["clipped_low"],
            "faces": [{"box": list(f.box), "person": f.person or "", "named": f.named, "blink": f.blink}
                      for f in p.faces]}


def build():
    photos, found = library()
    index = signals.PlaceIndex(found, roll_up=False)
    rules = {"max_cos": pipeline.MAX_COS, "phash_bits": layout.PHASH_BITS,
             "burst": (select.BURST_SECONDS, select.BURST_COS), "shared_days": pipeline.SHARED_DAYS,
             "scene_gap": pipeline.SCENE_GAP_HOURS}
    stacks = signals.stacks(photos)
    found_trips = [{"key": t["key"], "start": t["start"], "end": t["end"], "photos": t["photos"]}
                   for t in trips.library_trips(photos, index)]
    weights = dict(select.WEIGHTS)
    _scores, _keep, standing = pipeline.prepare(photos, weights, stacks, found_trips, rules["max_cos"],
                                                rules["phash_bits"], rules["burst"], pipeline.sharpness_median(photos))
    start = pipeline.simulation_start(photos)
    summary, log = pipeline.run_user(photos, weights, stacks, start, 365, trips=found_trips, people_themes=True,
                                     **rules)
    vectors = np.stack([p.vector for p in photos]).astype("<f4")
    return {
        "version": "memories-daily/v1", "dims": DIMS, "start": start.isoformat(), "days": 365,
        "places": tsv(found),
        "photos": [photo_record(p) for p in photos],
        "vectors": base64.b64encode(vectors.tobytes()).decode(),
        "stacks": stacks,
        "trips": [{"key": t["key"], "start": t["start"].isoformat(), "end": t["end"].isoformat(),
                   "photos": t["photos"]} for t in found_trips],
        "standing": [{"kind": s["kind"], "key": s["key"], "anchor": s["anchor"].isoformat(), "picks": s["picks"],
                      "cover": s["cover"], "content": s["content"]} for s in standing],
        "shown": log, "summary": summary,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--out", default=OUT)
    args = parser.parse_args()
    case = build()
    data = json.dumps(case, ensure_ascii=False, separators=(",", ":")).encode()
    with open(args.out, "wb") as raw, gzip.GzipFile(fileobj=raw, mode="wb", compresslevel=9, mtime=0) as file:
        file.write(data)  # mtime 0: the same case gives the same bytes
    s = case["summary"]
    print(json.dumps({"photos": len(case["photos"]), "stacks": len(case["stacks"]), "trips": len(case["trips"]),
                      "standing": len(case["standing"]), "shown": len(case["shown"]),
                      "shown_by_kind": s["shown_by_kind"], "days_with_story": s["days_with_story"]}))
    if not math.isfinite(sum(e["score"] for e in case["shown"])):
        raise SystemExit("non-finite scores")


if __name__ == "__main__":
    main()
