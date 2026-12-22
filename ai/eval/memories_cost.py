"""Stage 7 stand-in: CPU time and peak memory of one daily memories run, models left out (development only).

E2 gate 3 is measured on the lab NAS: the CPU time and peak
memory of one daily pass without the models (initial bound: 5 minutes), and
1 GiB still free once the model is loaded. Until the NAS is free this runs the
same daily pass on the development machine, in the evaluation container
pinned to as many logical CPUs as the NAS's i3-12100 has (docker
--cpuset-cpus 0-7), for libraries of growing size:

- user: each camroll library alone (500-1,000 photos);
- all: the 20 libraries as one (15,607 photos);
- all3: that library three times, the copies moved 12 and 24 years later
  (about 47,000 photos; 12 keeps 29 February on a leap year).

Each size runs in a child process of its own, so the peak resident memory
(getrusage) is that size's alone. The daily pass is memories_pipeline.run_user
with days=1: K1 over the whole library, S2 stacks, events and trips, then one
day of recall, R6 and V2. It recomputes everything, the worst case; caching
the per-photo scores would make it cheaper. Running it for 30 days as well
separates the per-day part from the part that does not depend on today. The
importance head is a per-photo signal worked out once when a photo is
indexed, so it is timed apart, per photo. The product runs the pass on one thread,
so the children do too (ONE_THREAD); CPU time adds up every thread, and OpenBLAS's
spin while they wait for each other. K3 rarity (weight 0 since
2026-11-16) is timed on the single libraries only and estimated beyond them:
it holds an n x n matrix.

    python -m eval.memories_cost --signals S --stacks S --model-dir M --head H --trips T [--out runs/memories/stage7-cost.json]

On the lab NAS no dataset may go (ai/AGENTS.md), so there it runs on libraries
memories_synth makes from a seed, with the rules of the E2 version (--adopted:
S3 is left out, it only drops photos; V1's near-copy line with pHash and the
burst check, R6 by shared photos, R2's 1.5 h scene):

    python -m eval.memories_cost --synthetic 10000 30000 100000 --adopted [--out ...]
"""

import argparse
import dataclasses
import json
import os
import platform
import subprocess
import sys
import time
from datetime import date, datetime

import numpy as np

from eval import (
    importance_head,
    memories_data,
    memories_layout as layout,
    memories_pipeline as pipeline,
    memories_select as select,
    memories_signals as signals,
    memories_synth as synth,
)

SIZES = ("user", "all", "all3")
SHIFTS = (12, 24)  # years; multiples of 4 keep 29 February valid
ONE_THREAD = {"OPENBLAS_NUM_THREADS": "1"}  # read when NumPy is imported, so it is set for the child, not in it
RARITY_LIMIT = 5000  # photos; above this the n x n matrix is only estimated


def peak_mib():
    """Peak resident memory of this process so far (Linux reports KiB). Imported
    here: the module does not exist on Windows, where only the tests run."""
    import resource

    return resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024


def threads():
    """Threads of this process: 1 when OpenBLAS kept to ONE_THREAD (it starts its own on import)."""
    return len(os.listdir("/proc/self/task"))


def shifted(photo, years, tag):
    """A copy of `photo` `years` later under a new key (for the all3 library)."""
    taken = photo.taken_at.replace(year=photo.taken_at.year + years) if photo.taken_at else None
    return dataclasses.replace(photo, key=f"{photo.key}#{tag}", library="all", taken_at=taken,
                               signals=dict(photo.signals))


def shifted_trip(trip, years, tag):
    out = dict(trip, key=f"{trip['key']}#{tag}", photos=[f"{k}#{tag}" for k in trip["photos"]])
    for field in ("start", "end"):
        value = datetime.fromisoformat(trip[field]) if isinstance(trip[field], str) else trip[field]
        out[field] = value.replace(year=value.year + years)
    return out


def libraries(size, photos_by_user, stacks_by_user, trips_by_user):
    """[(name, photos, stacks, trips)] for one size."""
    if size == "user":
        return [(user, photos, stacks_by_user.get(user, []), trips_by_user.get(user, []))
                for user, photos in sorted(photos_by_user.items())]
    photos = [dataclasses.replace(p, library="all") for user in sorted(photos_by_user) for p in photos_by_user[user]]
    stacks = [members for user in sorted(stacks_by_user) for members in stacks_by_user[user]]
    trips = [dict(trip, key=f"{user}|{trip['key']}") for user in sorted(trips_by_user) for trip in trips_by_user[user]]
    if size == "all3":
        base_photos, base_stacks, base_trips = list(photos), list(stacks), list(trips)
        for years in SHIFTS:
            tag = f"+{years}y"
            photos += [shifted(p, years, tag) for p in base_photos]
            stacks += [[f"{k}#{tag}" for k in members] for members in base_stacks]
            trips += [shifted_trip(t, years, tag) for t in base_trips]
    return [(size, photos, stacks, trips)]


def timed(fn, *args, **kwargs):
    cpu, wall = time.process_time(), time.perf_counter()
    result = fn(*args, **kwargs)
    return result, round(time.process_time() - cpu, 3), round(time.perf_counter() - wall, 3)


def adopted_rules():
    """run_user's settings of the E2 version (memories_pipeline's bare flags)."""
    return {"max_cos": pipeline.MAX_COS, "phash_bits": layout.PHASH_BITS, "burst": (select.BURST_SECONDS, select.BURST_COS),
            "shared_days": pipeline.SHARED_DAYS, "scene_gap": pipeline.SCENE_GAP_HOURS}


def measure(name, photos, stacks, trips, head, weights, rules=None):
    """One library: importance per photo, the daily pass, and 30 days of it."""
    rules = rules or {}
    last = max(p.taken_at for p in photos if p.taken_at)
    today = date(last.year + 1, 1, 1)
    row = {"library": name, "photos": len(photos), "today": today.isoformat()}
    _, cpu, _ = timed(pipeline.add_importance, photos, head)
    row["importance_cpu_ms_per_photo"] = round(1000 * cpu / len(photos), 3)
    (summary, _), cpu, wall = timed(pipeline.run_user, photos, weights, stacks, today, 1, None, None, True, trips, **rules)
    row.update(daily_cpu_s=cpu, daily_wall_s=wall, stories_considered={"events": summary["events"],
                                                                       "trips": summary["trips"]},
               shown_today=sum(summary["shown_by_kind"].values()))
    _, cpu30, _ = timed(pipeline.run_user, photos, weights, stacks, today, 30, None, None, True, trips, **rules)
    row["per_extra_day_cpu_s"] = round(max(0.0, cpu30 - row["daily_cpu_s"]) / 29, 4)
    present = [p for p in photos if p.vector is not None]
    row["rarity_matrix_mib"] = round(2 * len(present) ** 2 * 8 / 2**20)  # similarity + its sorted copy, float64
    return row


def time_rarity(rows, photos_by_row):
    """K3's CPU time for the small libraries. Its n x n matrix is not part of the daily pass (weight 0),
    so it runs only once the peak memory of every library has been read."""
    for row, photos in zip(rows, photos_by_row, strict=True):
        present = [p.vector for p in photos if p.vector is not None]
        if present and len(present) <= RARITY_LIMIT:
            _, row["rarity_cpu_s"], _ = timed(select.rarity, np.stack(present).astype(np.float64))


def child(args):
    started = peak_mib()
    rules = adopted_rules() if args.adopted else None
    if args.child.startswith("synthetic:"):
        n = int(args.child.split(":")[1])
        photos, stacks, trips = synth.library(n, seed=n)
        loaded = peak_mib()
        rows = [measure(f"synthetic-{n}", photos, stacks, trips, synth.head(), dict(select.WEIGHTS), rules)]
        rows[0].update(stacks=len(stacks), trip_count=len(trips))
        out = {"size": args.child, "interpreter_peak_mib": round(started), "after_loading_peak_mib": round(loaded),
               "final_peak_mib": round(peak_mib()), "threads": threads(), "libraries": rows}
        print(json.dumps(out))
        return
    table = signals.read_table(args.signals)
    vectors = memories_data.cached_vectors(args.model_dir, "camroll")
    photos_by_user = pipeline.load_photos(table, vectors)
    stacks_by_user = pipeline.read_stacks(args.stacks)
    trips_by_user = {}
    if args.trips:
        with open(args.trips, encoding="utf-8") as file:
            trips_by_user = json.load(file)
    head = importance_head.load_head(args.head)
    rows_in = libraries(args.child, photos_by_user, stacks_by_user, trips_by_user)
    del table, vectors
    loaded = peak_mib()
    rows = [measure(name, photos, stacks, trips, head, dict(select.WEIGHTS), rules) for name, photos, stacks, trips in rows_in]
    peak = peak_mib()
    time_rarity(rows, [photos for _name, photos, _stacks, _trips in rows_in])
    out = {"size": args.child, "interpreter_peak_mib": round(started), "after_loading_peak_mib": round(loaded),
           "final_peak_mib": round(peak), "threads": threads(), "libraries": rows}
    print(json.dumps(out))


def summarise(result):
    rows = result["libraries"]
    daily = sorted(r["daily_cpu_s"] for r in rows)
    return {"size": result["size"], "libraries": len(rows),
            "photos": rows[0]["photos"] if len(rows) == 1 else [min(r["photos"] for r in rows),
                                                                 max(r["photos"] for r in rows)],
            "daily_cpu_s_median": daily[len(daily) // 2], "daily_cpu_s_max": daily[-1],
            "threads": result["threads"], "peak_mib": result["final_peak_mib"], "after_loading_mib": result["after_loading_peak_mib"]}


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--signals")
    parser.add_argument("--stacks")
    parser.add_argument("--model-dir")
    parser.add_argument("--head", help="exported importance head (.npz)")
    parser.add_argument("--synthetic", type=int, nargs="+", metavar="PHOTOS",
                        help="measure memories_synth libraries of these sizes instead of camroll (no dataset needed)")
    parser.add_argument("--adopted", action="store_true", help="run the daily pass with the rules of the E2 version")
    parser.add_argument("--trips", help="memories_trips output (camroll-trips.json)")
    parser.add_argument("--sizes", nargs="+", choices=SIZES, default=list(SIZES))
    parser.add_argument("--out", default=os.path.join(pipeline.RUNS, "stage7-cost.json"))
    parser.add_argument("--child", help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.child:
        child(args)
        return
    if args.synthetic:
        passed, sizes = [], [f"synthetic:{n}" for n in args.synthetic]
    else:
        if not all((args.signals, args.stacks, args.model_dir, args.head)):
            parser.error("--signals, --stacks, --model-dir and --head are needed without --synthetic")
        passed, sizes = ["--signals", args.signals, "--stacks", args.stacks, "--model-dir", args.model_dir,
                         "--head", args.head], args.sizes
        if args.trips:
            passed += ["--trips", args.trips]
    if args.adopted:
        passed.append("--adopted")
    results = []
    for size in sizes:
        done = subprocess.run([sys.executable, "-m", "eval.memories_cost", *passed, "--child", size],
                              check=False, capture_output=True, text=True, env={**os.environ, **ONE_THREAD})
        if done.returncode:
            raise SystemExit(f"size {size} failed:\n{done.stderr[-3000:]}")
        results.append(json.loads(done.stdout.strip().splitlines()[-1]))
        print(json.dumps(summarise(results[-1])), flush=True)
    report = {"written": datetime.now().isoformat(timespec="seconds"), "python": platform.python_version(),
              "numpy": np.__version__, "machine": platform.machine(), "cpus": len(os.sched_getaffinity(0)),
              "weights": select.WEIGHTS, "rules": adopted_rules() if args.adopted else None, "summary": [summarise(r) for r in results], "results": results}
    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    with open(args.out, "w", encoding="utf-8") as file:
        json.dump(report, file, ensure_ascii=False, indent=1)
    print(f"wrote {args.out}")


if __name__ == "__main__":
    main()
