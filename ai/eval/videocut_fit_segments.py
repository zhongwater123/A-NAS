"""Fit the one deployment classifier on judged JD Top-6 and confirmed negatives."""
import argparse
import csv
import json
from pathlib import Path


def read(path):
    with path.open(encoding="utf-8-sig", newline="") as stream:
        return list(csv.DictReader(stream))


def samples(root):
    gates = {(r["g"], r["q"]): r for r in read(root / "jieba_check_1215/cases.csv")
             if r["method"] == "S" and r["rule"] == "fallback"}
    labels = {r["key"]: r for r in read(root / "retrieval_overview_1215/per_query.csv") if r["method"] == "JD"}
    seen = set()
    for row in read(root / "jieba_check_1215/S.csv"):
        key = row["g"], row["q"]
        if key in seen:
            raise ValueError("duplicate query within a library")
        seen.add(key)
        gate = gates[key]
        if row["key"]:
            label = labels[row["key"]]
            if (label["q"], label["ids"], label["bits"]) != (row["q"], row["top"], gate["bits"]):
                raise ValueError("JD labels do not match the ranked candidates")
            bits = label["bits"]
        elif gate["truth"] == "没有":
            bits = "000000"
        else:
            continue
        evidence = json.loads(row["evidence"])
        if len(bits) != 6 or len(evidence) != 6 or len(row["top"].split()) != 6:
            raise ValueError("expected six ranked positions")
        for features, bit in zip(evidence, bits, strict=True):
            if bit in {"0", "1"}:
                yield features, int(bit)


def fit(root):
    from sklearn.linear_model import LogisticRegression
    from sklearn.preprocessing import StandardScaler

    features, labels = zip(*samples(root), strict=True)
    scaler = StandardScaler().fit(features)
    model = LogisticRegression(max_iter=1000).fit(scaler.transform(features), labels)
    return {"count": len(labels), "positive": sum(labels), "mean": scaler.mean_.tolist(),
            "std": scaler.scale_.tolist(), "coef": model.coef_[0].tolist(), "intercept": float(model.intercept_[0])}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    print(json.dumps(fit(parser.parse_args().root), indent=2))
