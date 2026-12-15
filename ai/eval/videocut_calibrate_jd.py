"""Fit a single JD gate on labelled main cases in the local query.csv export."""
import argparse
import csv
import math
import statistics
from itertools import pairwise
from pathlib import Path


def fit(rows):
    cases = [r for r in rows if r["method"] == "S" and r["truth"] in {"有", "没有"}]
    features = [(float(r["peak"]), float(r["dense"]), math.log1p(float(r["keyword"]))) for r in cases]
    columns = list(zip(*features, strict=True))
    mean = tuple(map(statistics.fmean, columns))
    std = tuple(map(statistics.pstdev, columns))
    for name, scale in zip(("peak", "dense", "keyword"), std, strict=True):
        if scale == 0:
            raise ValueError(f"zero standard deviation: {name}")
    scores = [sum((v - m) / s for v, m, s in zip(x, mean, std, strict=True)) / 3 for x in features]
    unique = sorted(set(scores))
    cuts = [unique[0] - 1e-7, *((x + y) / 2 for x, y in pairwise(unique)), unique[-1] + 1e-7]
    pos = [s for s, r in zip(scores, cases, strict=True) if r["truth"] == "有"]
    neg = [s for s, r in zip(scores, cases, strict=True) if r["truth"] == "没有"]

    def loss(cut):
        fp = sum(s >= cut for s in neg) / len(neg)
        fn = sum(s < cut for s in pos) / len(pos)
        return fp + fn, fp

    return len(pos), len(neg), mean, std, min(cuts, key=loss)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("csv", type=Path)
    with parser.parse_args().csv.open(encoding="utf-8-sig", newline="") as stream:
        print(fit(csv.DictReader(stream)))
