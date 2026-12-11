"""CUFED's own measure for picking important photos, MAP@t%, for our scores (development only).

Wang et al. (CVPR 2016) report, on CUFED's test albums, MAP@5% of 0.122 for
random order, 0.139 for an aesthetic model, 0.252 for generic features with a
shallow model (Pre-SVM), 0.305 for their ensemble and 0.328 for a held-out
person. Our earlier figures (NDCG, mean per-album Spearman 0.41 against the
mean of all annotators) cannot be set beside those: the paper's 0.40 is the
Spearman between two groups of annotators (2 against 3), a different quantity.

Here, per album, the relevant photos are exactly max(1, floor(t * n)) of
the top by ground-truth score (ties broken at random), and AP is the mean
precision at the rank of each relevant photo in the order a score gives.
Random order is averaged over RANDOM_RUNS shuffles; its value checks the
protocol against the paper's: 0.118 here against 0.122 there (2026-12-03),
whereas counting every photo tied at the cut as relevant gives 0.172. Both
are reported. The
albums are the 133 of the CUFED-AlbumBench mirror (CUFED's test albums are
479), so the comparison is of magnitudes, not a replication.

    python -m eval.memories_cufed_map --model-dir <vector cache> [--out runs/memories/cufed-map.json]
"""

import argparse
import csv
import json
import math
import os

import numpy as np

from eval import datasets, memories_data, memories_signals as signals

TOPS = (0.05, 0.10)
RANDOM_RUNS = 200
PAPER = {"random": 0.122, "aesthetic": 0.139, "Pre-SVM": 0.252, "ensemble": 0.305, "human": 0.328}


def relevant(truth, top, rng, ties=False):
    """Flags of the album's top t%: exactly max(1, floor(t n)) photos, or with ties=True every photo
    scoring at least the ceil(t n)-th."""
    n = len(truth)
    if ties:
        cut = sorted(truth, reverse=True)[max(1, math.ceil(top * n)) - 1]
        return [score >= cut for score in truth]
    order = np.argsort(-(np.asarray(truth, dtype=float) + rng.random(n) * 1e-9))
    flags = [False] * n
    for i in order[: max(1, int(top * n))]:
        flags[i] = True
    return flags


def average_precision(order_scores, relevant_flags, rng=None):
    """AP of the order that sorts `order_scores` descending (ties broken at random when rng is given)."""
    n = len(order_scores)
    jitter = rng.random(n) * 1e-9 if rng is not None else np.zeros(n)
    order = np.argsort(-(np.asarray(order_scores, dtype=float) + jitter), kind="stable")
    hits, total = 0, 0.0
    for rank, i in enumerate(order, 1):
        if relevant_flags[i]:
            hits += 1
            total += hits / rank
    return total / max(1, sum(relevant_flags))


def read_scores(path, column):
    with open(path, encoding="utf-8", newline="") as file:
        return {row["key"]: float(row[column]) for row in csv.DictReader(file) if row.get(column)}


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--model-dir", required=True)
    parser.add_argument("--out", default=os.path.join(datasets.ROOT, "runs", "memories", "cufed-map.json"))
    args = parser.parse_args()
    with open(os.path.join(datasets.ROOT, "cufed-albumbench", "image_importance.json"), encoding="utf-8") as file:
        albums = json.load(file)
    vectors = memories_data.cached_vectors(args.model_dir, "cufed")
    queries = memories_data.load_npz(os.path.join(args.model_dir, memories_data.QUERY_CACHE_NAME))
    matrices = {g: signals.query_matrix(g, queries) for g in ("aesthetic_positive", "aesthetic_negative")}
    runs = os.path.join(datasets.ROOT, "runs", "memories")
    scorers = {
        "importance head (out of fold)": read_scores(os.path.join(runs, "cufed-learned.csv"), "learned"),
        "LAION aesthetic": read_scores(os.path.join(runs, "cufed-aesthetic.csv"), "laion"),
    }
    prompt = {}
    for album in albums.values():
        for _url, key, _score in album:
            k = f"cufed:{key}"
            if k in vectors:
                v = vectors[k]
                prompt[k] = float((matrices["aesthetic_positive"] @ v).max() - (matrices["aesthetic_negative"] @ v).max())
    scorers["prompt aesthetic (ours)"] = prompt
    rng = np.random.default_rng(0)
    report = {"albums": 0, "paper_cufed_test_map5": PAPER, "map": {}}
    modes = ("exact", "ties")
    results = {mode: {name: {t: [] for t in TOPS} for name in ["random", *scorers]} for mode in modes}
    for album in albums.values():
        keys = [f"cufed:{key}" for _url, key, _s in album]
        truth = [s for _url, _key, s in album]
        if len(keys) < 2:
            continue
        report["albums"] += 1
        for mode in modes:
            for top in TOPS:
                flags = relevant(truth, top, rng, ties=mode == "ties")
                results[mode]["random"][top].append(np.mean([average_precision(np.zeros(len(keys)), flags, rng)
                                                             for _ in range(RANDOM_RUNS)]))
                for name, scores in scorers.items():
                    if all(k in scores for k in keys):
                        results[mode][name][top].append(average_precision([scores[k] for k in keys], flags, rng))
    for mode in modes:
        report["map"][mode] = {}
        for name, by_top in results[mode].items():
            row = {f"MAP@{int(t * 100)}%": round(float(np.mean(v)), 3) if v else None for t, v in by_top.items()}
            row["albums"] = len(by_top[TOPS[0]])
            report["map"][mode][name] = row
    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    with open(args.out, "w", encoding="utf-8") as file:
        json.dump(report, file, ensure_ascii=False, indent=1)
    print(json.dumps(report, ensure_ascii=False, indent=1))


if __name__ == "__main__":
    main()
