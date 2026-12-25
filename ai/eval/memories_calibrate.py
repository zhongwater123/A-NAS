"""Hard lines and checks for the album-memories signals (development only).

Stage 1 of the offline experiment. The decided gate (E2, D1): a signal that
takes photos out has a hard line where, among the photos it takes out, the
share that truly should go has a one-sided 95% Wilson lower bound of at least
80%; recall is reported but sets no gate. As in eval.calibrate, the line is
the lowest score that still clears the bound over at least MIN_FLAGGED photos,
chosen on one stable half of the samples (by a hash of the key, as
eval.ocr_route does) and reported on the other.

Inputs are plain CSV files so that each signal's scoring step, a dataset's
labels and people's judgments stay apart:

- scores: key,score (memories_signals' values, written by `vector-scores`
  or the Worker for S4's blink scores);
- labels: key,bad (1 should be taken out, 0 should stay), from a dataset or
  from people's judging of camroll samples.

    python -m eval.memories_calibrate line --scores s.csv --labels l.csv --name s3-document --report r.json
    python -m eval.memories_calibrate line --direction low ... (S1: low sharpness is blurred)
    python -m eval.memories_calibrate vector-scores --signal document --out document.csv
"""

import argparse
import csv
import datetime as clock
import hashlib
import json
import os
import subprocess

from eval import datasets, memories_data, memories_signals
from eval.memories_types import wilson_lower

MIN_LOWER = 0.8
MIN_FLAGGED = 10


def half(key):
    """"calibration" or "test", by the first byte of the key's SHA-256 (eval.ocr_route)."""
    return "calibration" if hashlib.sha256(key.encode()).digest()[0] % 2 == 0 else "test"


def oriented(score, direction):
    """Scores turned so that higher means "take it out"."""
    return score if direction == "high" else -score


def hard_line(samples, direction="high", min_lower=MIN_LOWER, min_flagged=MIN_FLAGGED):
    """The hard line over (score, bad) samples: the most permissive threshold
    whose flagged photos (score >= line for "high", <= for "low") are bad with a
    Wilson lower bound of at least min_lower over at least min_flagged photos;
    None when no threshold is credible."""
    known = [(oriented(score, direction), bad) for score, bad in samples if score is not None]
    known.sort(key=lambda item: -item[0])
    right = 0
    best = None
    for k, (score, bad) in enumerate(known, start=1):
        right += bool(bad)
        # Ties: only a threshold that takes in every photo of its score counts.
        if k < len(known) and known[k][0] == score:
            continue
        if k >= min_flagged and wilson_lower(right, k) >= min_lower:
            best = score
    return None if best is None else oriented(best, direction)


def flagged(score, line, direction):
    return score is not None and line is not None and (score >= line if direction == "high" else score <= line)


def evaluate(samples, line, direction="high"):
    """What a line does on (score, bad) samples: how many it takes out, the share
    of those that are bad and its lower bound, recall of the bad, and how many of
    the photos that should stay it takes out."""
    taken = [bad for score, bad in samples if flagged(score, line, direction)]
    bad_total = sum(bool(bad) for _score, bad in samples)
    good_total = len(samples) - bad_total
    right = sum(bool(bad) for bad in taken)
    return {"samples": len(samples), "bad": bad_total, "taken": len(taken),
            "precision": right / len(taken) if taken else None,
            "precision_lower": wilson_lower(right, len(taken)) if taken else None,
            "recall": right / bad_total if bad_total else None,
            "good_taken": (len(taken) - right) / good_total if good_total else None}


def calibrate(scores, labels, direction="high", min_lower=MIN_LOWER, min_flagged=MIN_FLAGGED):
    """Sets the line on the calibration half and reports both halves."""
    halves = {"calibration": [], "test": []}
    for key, bad in labels.items():
        halves[half(key)].append((scores.get(key), bad))
    line = hard_line(halves["calibration"], direction, min_lower, min_flagged)
    passed = None
    if line is not None:
        test = evaluate(halves["test"], line, direction)
        passed = test["precision_lower"] is not None and test["precision_lower"] >= min_lower
    return {"line": line, "direction": direction, "min_lower": min_lower, "passes_on_test": passed,
            "calibration": evaluate(halves["calibration"], line, direction),
            "test": evaluate(halves["test"], line, direction),
            "unscored": sum(1 for key in labels if scores.get(key) is None)}


def read_scores(path):
    with open(path, encoding="utf-8", newline="") as file:
        return {row["key"]: (float(row["score"]) if row["score"] not in ("", "None") else None)
                for row in csv.DictReader(file)}


def read_labels(path):
    with open(path, encoding="utf-8", newline="") as file:
        return {row["key"]: row["bad"].strip() in ("1", "true", "yes") for row in csv.DictReader(file)}


def write_scores(path, scores):
    with open(path, "w", encoding="utf-8", newline="") as file:
        writer = csv.writer(file)
        writer.writerow(["key", "score"])
        for key in sorted(scores):
            writer.writerow([key, "" if scores[key] is None else repr(scores[key])])


def commit():
    try:
        return subprocess.run(["git", "rev-parse", "HEAD"], cwd=datasets.REPO, capture_output=True,  # noqa: S607
                              text=True, check=True, timeout=10).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return None


def write_report(path, name, params, result):
    """One JSON report: what ran, on what, and the numbers (E3)."""
    report = {"name": name, "commit": commit(), "written": clock.datetime.now(clock.UTC).isoformat(timespec="seconds"),
              "params": params, "result": result}
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    with open(path, "w", encoding="utf-8", newline="\n") as file:
        json.dump(report, file, ensure_ascii=False, indent=2)
        file.write("\n")
    return report


def vector_scores(signal, model_dir):
    """One of memories_signals.vector_signals' values for every camroll photo,
    from the vectors and query vectors memories_data cached."""
    vectors = memories_data.cached_vectors(model_dir, "camroll")
    queries = memories_data.load_npz(os.path.join(model_dir, memories_data.QUERY_CACHE_NAME))
    matrices = {group: memories_signals.query_matrix(group, queries) for group in memories_signals.queries()}
    return {key: memories_signals.vector_signals(vector, matrices)[signal] for key, vector in vectors.items()}


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="command", required=True)
    line = sub.add_parser("line", help="set a hard line on the calibration half, report the test half")
    line.add_argument("--scores", required=True)
    line.add_argument("--labels", required=True)
    line.add_argument("--direction", choices=("high", "low"), default="high")
    line.add_argument("--min-lower", type=float, default=MIN_LOWER)
    line.add_argument("--name", required=True)
    line.add_argument("--report", default=None)
    vec = sub.add_parser("vector-scores", help="document, aesthetic, nudity or injury for every camroll photo")
    vec.add_argument("--signal", choices=("document", "aesthetic", "nudity", "injury"), required=True)
    vec.add_argument("--model-dir", required=True, help="cache/<model ID>-e512 under $ANAS_DATASETS")
    vec.add_argument("--out", required=True)
    args = parser.parse_args()

    if args.command == "vector-scores":
        write_scores(args.out, vector_scores(args.signal, args.model_dir))
        return
    params = {"scores": args.scores, "labels": args.labels, "direction": args.direction}
    result = calibrate(read_scores(args.scores), read_labels(args.labels), args.direction, args.min_lower)
    report = args.report or os.path.join(datasets.ROOT, "runs", "memories", f"{args.name}.json")
    write_report(report, args.name, params, result)
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
