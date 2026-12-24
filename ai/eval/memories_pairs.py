"""S2's judged pairs: the scan of W and tau (development only).

Stage 2 of the offline experiment. Photo Triage and California-ND are gone,
so people judged 300 pairs of neighbouring photos on camroll's real streams
(labels/s2: 同一瞬间, 不同 or 说不准): consecutive photos of one user at most
PAIR_WINDOW apart, sampled evenly across the cosine bins BIN_EDGES, so that
the judging covers every threshold the scan tries.

The scan sets S2's window W and cosine tau as the decided gate says:
among the pairs S2 would merge, the share people called the same moment has a
one-sided 95% Wilson lower bound of at least 80%; of the settings that pass,
the one that merges the most same-moment pairs wins.

    python -m eval.memories_pairs --judged s2.json --model-dir <cache> [--report runs/memories/s2-scan.json]
"""

import argparse
import bisect
import collections
import json
import os
from datetime import timedelta

from eval import datasets, memories_calibrate, memories_data, memories_signals
from eval.memories_types import wilson_lower

WINDOWS = (2, 5, 10, 20, 30)  # seconds
# Pairs further apart than the widest W are never merged: judging them adds nothing.
PAIR_WINDOW = timedelta(seconds=max(WINDOWS))
COSINES = (0.86, 0.88, 0.90, 0.92, 0.94, 0.96, 0.97)
BIN_EDGES = (0.0, 0.8, 0.86, 0.9, 0.94, 0.97, 1.01)


def bin_of(cosine, edges=BIN_EDGES):
    return max(0, min(bisect.bisect_right(edges, cosine) - 1, len(edges) - 2))


def bin_weights(judged, population, edges=BIN_EDGES):
    """Each judged pair's weight: the candidate pairs in its cosine bin over the
    pairs judged from it. The same number was sampled from every bin, so
    without weights the rare high-cosine bins would count as much as the
    common low ones."""
    in_population = collections.Counter(bin_of(cosine, edges) for cosine in population)
    sampled = collections.Counter(bin_of(p["cosine"], edges) for p in judged)
    return [in_population[bin_of(p["cosine"], edges)] / sampled[bin_of(p["cosine"], edges)] for p in judged]


def measure(decided, window, cosine, same_total):
    """Merged pairs at (W, tau), weighted: precision, its Wilson lower bound
    over the effective sample size (Kish), and recall of same-moment pairs."""
    merged = [(p, w) for p, w in decided if p["seconds"] <= window and p["cosine"] >= cosine]
    weight = sum(w for _p, w in merged)
    right = sum(w for p, w in merged if p["answer"] == "same")
    effective = weight * weight / sum(w * w for _p, w in merged) if merged else 0.0
    precision = right / weight if merged else None
    return {"window": window, "cosine": cosine, "merged": len(merged),
            "same": sum(p["answer"] == "same" for p, _w in merged),
            "precision": precision, "effective": effective,
            "lower": wilson_lower(precision * effective, effective) if merged else None,
            "recall": right / same_total if same_total else None}


def scan(judged, weights=None, windows=WINDOWS, cosines=COSINES, min_lower=memories_calibrate.MIN_LOWER):
    """Every (W, tau) on the judged pairs (weighted by bin_weights when given):
    pairs merged, the share judged the same moment with its Wilson lower bound,
    and recall; plus the chosen setting, the one that merges the most
    same-moment pairs among those that clear the gate over at least
    MIN_FLAGGED pairs (ties: the shorter window, the higher cosine). Pairs
    answered 说不准 or not at all are left out."""
    weights = weights or [1.0] * len(judged)
    decided = [(p, w) for p, w in zip(judged, weights, strict=True) if p.get("answer") in ("same", "different")]
    same_total = sum(w for p, w in decided if p["answer"] == "same")
    grid = [measure(decided, window, cosine, same_total) for window in windows for cosine in cosines]
    passing = [g for g in grid if g["merged"] >= memories_calibrate.MIN_FLAGGED and g["lower"] >= min_lower]
    best = max(passing, key=lambda g: (g["recall"], -g["window"], g["cosine"])) if passing else None
    return {"decided": len(decided), "same": sum(p["answer"] == "same" for p, _w in decided), "grid": grid, "chosen": best}


def calibrate(judged, weights=None, **params):
    """The setting chosen on the calibration half (memories_calibrate.half of
    "key_a|key_b"), then measured on the test half and on all pairs."""
    weights = weights or [1.0] * len(judged)
    halves = {"calibration": ([], []), "test": ([], [])}
    for pair, weight in zip(judged, weights, strict=True):
        part = halves[memories_calibrate.half(f"{pair['key_a']}|{pair['key_b']}")]
        part[0].append(pair)
        part[1].append(weight)
    chosen = scan(*halves["calibration"], **params)
    result = {"calibration": chosen, "chosen": chosen["chosen"], "test": None, "all": scan(judged, weights, **params)}
    if chosen["chosen"] is not None:
        window, cosine = chosen["chosen"]["window"], chosen["chosen"]["cosine"]
        test = scan(*halves["test"], windows=(window,), cosines=(cosine,))
        result["test"] = test["grid"][0]
        result["test"]["passes"] = (test["grid"][0]["merged"] >= memories_calibrate.MIN_FLAGGED
                                    and test["grid"][0]["lower"] >= params.get("min_lower", memories_calibrate.MIN_LOWER))
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--judged", required=True)
    parser.add_argument("--model-dir", required=True, help="to count the candidate pairs in each cosine bin")
    parser.add_argument("--report", default=os.path.join(datasets.ROOT, "runs", "memories", "s2-scan.json"))
    args = parser.parse_args()
    with open(args.judged, encoding="utf-8") as file:
        judged = json.load(file)["pairs"]
    photos = memories_data.photos(None, memories_data.cached_vectors(args.model_dir, "camroll"))
    population = [cosine for _a, _b, cosine in memories_signals.neighbour_pairs(photos, PAIR_WINDOW)]
    result = calibrate(judged, bin_weights(judged, population))
    result["population"] = len(population)
    memories_calibrate.write_report(args.report, "s2-scan", {"judged": args.judged, "model_dir": args.model_dir}, result)
    print(json.dumps({"chosen": result["chosen"], "test": result["test"]}, ensure_ascii=False, indent=1))


if __name__ == "__main__":
    main()
