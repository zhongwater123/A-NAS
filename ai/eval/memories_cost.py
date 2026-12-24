"""Stage 7: CPU time and peak memory of one daily memories run, models left out (development only).

E2 gate 3 is measured on the lab NAS: the CPU time and peak memory of one daily
pass without the models (initial bound: 5 minutes), and 1 GiB still free once the
model is loaded. No dataset may go to the NAS (ai/AGENTS.md), so the pass runs on
libraries memories_synth makes from a seed; memories_nas_cost.sh runs it there.

Each size runs in a child process of its own, so the peak resident memory
(getrusage) is that size's alone. The daily pass is memories_pipeline.run_user
with days=1: K1 over the whole library, S2 stacks, events and trips, then one
day of recall, R6 and V2. It recomputes everything, the worst case; caching
the per-photo scores would make it cheaper. Running it for 30 days as well
separates the per-day part from the part that does not depend on today. The
importance head is a per-photo signal worked out once when a photo is
indexed, so it is timed apart, per photo. The product runs the pass on one thread,
so the children do too (ONE_THREAD); CPU time adds up every thread, and OpenBLAS's
spin while they wait for each other.

--adopted runs it with the rules of the E2 version (S3 is left out, it only drops
photos; V1's near-copy line with pHash and the burst check, R6 by shared photos,
R2's 1.5 h scene).

    python -m eval.memories_cost --synthetic 10000 30000 100000 --adopted [--out runs/memories/stage7-cost.json]
"""

import argparse
import json
import os
import platform
import subprocess
import sys
import time
from datetime import date, datetime

import numpy as np

from eval import (
    memories_layout as layout,
    memories_pipeline as pipeline,
    memories_select as select,
    memories_synth as synth,
)

ONE_THREAD = {"OPENBLAS_NUM_THREADS": "1"}  # read when NumPy is imported, so it is set for the child, not in it


def peak_mib():
    """Peak resident memory of this process so far (Linux reports KiB). Imported
    here: the module does not exist on Windows, where only the tests run."""
    import resource

    return resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024


def threads():
    """Threads of this process: 1 when OpenBLAS kept to ONE_THREAD (it starts its own on import)."""
    return len(os.listdir("/proc/self/task"))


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
    (summary, _), cpu, wall = timed(pipeline.run_user, photos, weights, stacks, today, 1, trips, **rules)
    row.update(daily_cpu_s=cpu, daily_wall_s=wall, stories_considered={"events": summary["events"],
                                                                       "trips": summary["trips"]},
               shown_today=sum(summary["shown_by_kind"].values()))
    _, cpu30, _ = timed(pipeline.run_user, photos, weights, stacks, today, 30, trips, **rules)
    row["per_extra_day_cpu_s"] = round(max(0.0, cpu30 - row["daily_cpu_s"]) / 29, 4)
    return row


def child(photos, adopted):
    """Measures one synthetic library in this process and prints the result as JSON."""
    started = peak_mib()
    made, stacks, trips = synth.library(photos, seed=photos)
    loaded = peak_mib()
    row = measure(f"synthetic-{photos}", made, stacks, trips, synth.head(), dict(select.WEIGHTS),
                  adopted_rules() if adopted else None)
    row.update(stacks=len(stacks), trip_count=len(trips))
    print(json.dumps({"size": f"synthetic:{photos}", "interpreter_peak_mib": round(started),
                      "after_loading_peak_mib": round(loaded), "final_peak_mib": round(peak_mib()), "threads": threads(),
                      "libraries": [row]}))


def summarise(result):
    (row,) = result["libraries"]
    return {"size": result["size"], "photos": row["photos"], "daily_cpu_s": row["daily_cpu_s"],
            "threads": result["threads"], "peak_mib": result["final_peak_mib"], "after_loading_mib": result["after_loading_peak_mib"]}


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--synthetic", type=int, nargs="+", metavar="PHOTOS", required=True,
                        help="the sizes of the memories_synth libraries to measure")
    parser.add_argument("--adopted", action="store_true", help="run the daily pass with the rules of the E2 version")
    parser.add_argument("--out", default=os.path.join(pipeline.RUNS, "stage7-cost.json"))
    parser.add_argument("--child", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.child:
        child(args.synthetic[0], args.adopted)
        return
    results = []
    for size in args.synthetic:
        done = subprocess.run([sys.executable, "-m", "eval.memories_cost", "--child", "--synthetic", str(size),
                               *(["--adopted"] if args.adopted else [])],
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
