"""Stage 2: R1 event boundaries within a day, scored against the user's labels (development only).

memories_label's r1 pages asked, for every gap of at least 20 minutes inside one
day (04:00 to 04:00), whether a new event starts there; gaps across a day
boundary are events by definition and were not asked. This scores rules on
those within-day decisions only, where they differ:

- fixed: a gap of at least `hours` (R1 today: 6 hours, so a day is one event);
- visual: a gap of at least `short` hours whose photos change, 1 - cosine of the
  mean vectors of up to K photos before and after (same day) >= `change`, or any
  gap of at least `long` hours.

Decided before the second library was scored (2026-11-18): calibrate on the first
labelled library (13544852_N04), validate on the second (21146772_N06); R1
changes only if a rule is clearly better on the validation library ("效果明显更好
就换", 选型卡 A, R1).

    python -m eval.memories_boundaries --model-dir <vector cache> [--out runs/memories/r1-boundaries.json]

Measures (2026-12-03, after the literature review): exact F1 alone cannot tell
two rules apart -- two annotators agree on only 56.9% of exact boundaries in
Bosselut et al. (ACL 2016), 77.5% within two photos. So each rule also gets a
tolerant F1 (a cut matches a marked cut at most TOLERANCE photos away, one to
one) and Pr_error, the mean of the miss rate (marked cuts not made) and the
false-alarm rate (cuts made where none is marked), as in Gozali et al. (2012);
when two rules tie, the one that misses fewer is better, since a cut too many
is one tap to undo.
"""

import argparse
import json
import os

import numpy as np

from eval import datasets, memories_data, memories_label, memories_recall as recall

K = 3
TOLERANCE = 2  # photos
CALIBRATE, VALIDATE = "13544852_N04", "21146772_N06"
SHORTS = (0.25, 0.5, 0.75, 1, 1.5, 2, 3)
CHANGES = (0, 0.05, 0.1, 0.15, 0.2, 0.25, 0.3, 0.35, 0.4)
LONGS = (2, 3, 4, 6, 99)


def within_day(times, vectors, labels, k=K):
    """[(index, gap hours, visual change, marked)] for every within-day decision of a page."""
    asked, locked, cuts = set(labels["asked"]), set(labels["locked"]), set(labels["cuts"])
    rows = []
    for i in sorted(asked - locked):
        day = recall.story_day(times[i])
        before = [j for j in range(max(0, i - k), i) if recall.story_day(times[j]) == day]
        after = [j for j in range(i, min(len(times), i + k)) if recall.story_day(times[j]) == day]
        a, b = vectors[before].mean(0), vectors[after].mean(0)
        change = 1 - float(a @ b / (np.linalg.norm(a) * np.linalg.norm(b)))
        rows.append((i, (times[i] - times[i - 1]).total_seconds() / 3600, change, i in cuts))
    return rows


def fixed(hours):
    return lambda row: row[1] >= hours


def visual(short, change, long):
    return lambda row: row[1] >= long or (row[1] >= short and row[2] >= change)


def scores(rows, rule):
    tp = sum(1 for r in rows if rule(r) and r[3])
    fp = sum(1 for r in rows if rule(r) and not r[3])
    fn = sum(1 for r in rows if not rule(r) and r[3])
    p = tp / (tp + fp) if tp + fp else 0.0
    r = tp / (tp + fn) if tp + fn else 0.0
    return {"f1": 2 * p * r / (p + r) if p + r else 0.0, "precision": p, "recall": r, "cuts": tp + fp, "truth": tp + fn}


def tolerant_scores(rows, rule, tolerance=TOLERANCE):
    """Scores where a cut matches a marked cut at most `tolerance` photos away (one to one, nearest first),
    plus Pr_error: the mean of the miss rate and the false-alarm rate over the decisions."""
    made = [r[0] for r in rows if rule(r)]
    marked = [r[0] for r in rows if r[3]]
    pairs = sorted((abs(a - b), a, b) for a in made for b in marked if abs(a - b) <= tolerance)
    used_made, used_marked = set(), set()
    for _d, a, b in pairs:
        if a not in used_made and b not in used_marked:
            used_made.add(a)
            used_marked.add(b)
    tp = len(used_made)
    p = tp / len(made) if made else 0.0
    r = tp / len(marked) if marked else 0.0
    exact = scores(rows, rule)
    negatives = sum(1 for row in rows if not row[3])
    false_alarms = sum(1 for row in rows if rule(row) and not row[3])
    miss = 1 - exact["recall"] if marked else 0.0
    fa = false_alarms / negatives if negatives else 0.0
    return {"f1_exact": round(exact["f1"], 3), f"f1_within_{tolerance}": round(2 * p * r / (p + r) if p + r else 0.0, 3),
            "miss_rate": round(miss, 3), "false_alarm_rate": round(fa, 3), "pr_error": round((miss + fa) / 2, 3),
            "cuts": len(made), "truth": len(marked)}


def auc(rows, column):
    pos = [r[column] for r in rows if r[3]]
    neg = [r[column] for r in rows if not r[3]]
    if not pos or not neg:
        return None
    return sum((p > n) + 0.5 * (p == n) for p in pos for n in neg) / (len(pos) * len(neg))


def calibrate(rows):
    """The visual rule with the best F1 on `rows` (ties to the first in grid order)."""
    best = None
    for short in SHORTS:
        for change in CHANGES:
            for long in LONGS:
                f1 = scores(rows, visual(short, change, long))["f1"]
                if best is None or f1 > best[0]:
                    best = (f1, {"short": short, "change": change, "long": long})
    return best[1]


def library_rows(user, vectors, root):
    with open(os.path.join(root, "labels", "r1", f"r1-{user}.json"), encoding="utf-8") as file:
        labels = json.load(file)
    stream = memories_label.read_stream(root, user)
    times = [t for _, t in stream]
    matrix = np.stack([vectors[memories_data.key_of(user, os.path.splitext(name)[0])] for name, _ in stream])
    return within_day(times, matrix, labels)


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--model-dir", required=True)
    parser.add_argument("--out", default=os.path.join(datasets.ROOT, "runs", "memories", "r1-boundaries.json"))
    args = parser.parse_args()
    vectors = memories_data.cached_vectors(args.model_dir, "camroll")
    rows = {user: library_rows(user, vectors, datasets.ROOT) for user in (CALIBRATE, VALIDATE)}
    params = calibrate(rows[CALIBRATE])
    rules = {"fixed 6h (R1 today)": fixed(6), "fixed 1h": fixed(1), "visual (calibrated)": visual(**params)}
    report = {"calibrated_on": CALIBRATE, "validated_on": VALIDATE, "visual_params": params, "k": K, "libraries": {}}
    for user, part in rows.items():
        report["libraries"][user] = {"decisions": len(part), "marked": sum(r[3] for r in part),
                                     "auc_gap": auc(part, 1), "auc_visual": auc(part, 2),
                                     "rules": {name: scores(part, rule) for name, rule in rules.items()},
                                     "measures": {name: tolerant_scores(part, rule) for name, rule in rules.items()}}
    half = len(memories_label.read_stream(datasets.ROOT, VALIDATE)) // 2
    for name, part in (("first half", [r for r in rows[VALIDATE] if r[0] < half]),
                       ("second half", [r for r in rows[VALIDATE] if r[0] >= half])):
        report["libraries"][f"{VALIDATE} {name}"] = {
            "decisions": len(part), "marked": sum(r[3] for r in part), "auc_gap": auc(part, 1),
            "auc_visual": auc(part, 2), "rules": {n: scores(part, rule) for n, rule in rules.items()},
            "measures": {n: tolerant_scores(part, rule) for n, rule in rules.items()}}
    with open(args.out, "w", encoding="utf-8") as file:
        json.dump(report, file, ensure_ascii=False, indent=1)
    print(json.dumps(report, ensure_ascii=False, indent=1))


if __name__ == "__main__":
    main()
