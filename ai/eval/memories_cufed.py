"""Stage 3 of the album-memories experiment: picking photos, scored on CUFED (development only).

CUFED's Hugging Face mirror (133 test albums, 5,665 photos, each rated for
event-specific importance by five people) stands in for a story's candidates.
Each album is treated as one story and one library: K1 scores its photos from
S1 sharpness and exposure, S6 aesthetic and K3 rarity (CUFED carries no people
library, so K2 is left out), V1 picks them, and the picks, ranked by score, are
compared with the importance ratings:

- NDCG@picks and the share of picks among the album's most important photos;
- against random picks (mean of 20 draws) and evenly spaced picks;
- weights chosen by grid search with 5-fold cross-validation over albums (an
  album's fold comes from a hash of its name), so the reported score is always
  on albums the weights were not chosen on;
- lambda scanned at the chosen weights.

    python -m eval.memories_cufed --model-dir <vector cache directory>
        [--scores <csv> --aesthetic <column>] [--albums N]

With --scores and --aesthetic, the aesthetic signal is replaced by that column
of a CSV keyed by cufed:<album>/<photo ID> (memories_aesthetic writes topiq and
laion; other scorers can add their own), so the same
grid and folds compare it with the prompt cosine. The report also gives the
NDCG of picking by the aesthetic signal alone.

Signals are computed once and kept in runs/memories/cufed-signals.json.
"""

import argparse
import hashlib
import itertools
import json
import os
import random
import subprocess
from datetime import UTC, datetime

import numpy as np

from eval import datasets, memories_data, memories_select as select, memories_signals as signals

CUFED = "cufed-albumbench"
EDGE = 512  # CUFED's images are Flickr copies of about 500 px, like camroll's
GRID = (0.0, 0.1, 0.2, 0.3)
LAMBDAS = (1.0, 0.85, 0.7, 0.5)
FOLDS = 5
RUNS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "runs", "memories")
TERMS = ("sharpness", "exposure", "aesthetic", "rarity")


def fold_of(album):
    return int(hashlib.sha256(album.encode()).hexdigest()[:8], 16) % FOLDS


def intent_albums(albums, albumbench_dir):
    """The same albums with importance replaced by AlbumBench's intent ratings: each
    photo's mean 0-3 rating over the album's rating queries (people asked how well
    it fits an album made for a stated purpose). Albums AlbumBench does not rate
    are dropped. A second, independently collected label for the same photos."""
    ratings = {}
    with open(os.path.join(albumbench_dir, "tasks.jsonl"), encoding="utf-8") as file:
        for line in file:
            task = json.loads(line)
            if task["task_type"] == "intent_rating":
                by_id = ratings.setdefault(task["album_id"], {})
                for image, rating in zip(task["target"]["images"], task["target"]["ratings"], strict=True):
                    by_id.setdefault(image, []).append(rating)
    names = {}
    with open(os.path.join(albumbench_dir, "albums.jsonl"), encoding="utf-8") as file:
        for line in file:
            album = json.loads(line)
            names[album["album_id"]] = {i["image_id"]: os.path.splitext(i["path"])[0] for i in album["images"]}
    out = {}
    for album, rows in albums.items():
        if album not in ratings:
            continue
        mean = {names[album][image]: sum(r) / len(r) for image, r in ratings[album].items()}
        kept = [[url, name, mean[name]] for url, name, _score in rows if name in mean]
        if len(kept) >= 2:
            out[album] = kept
    return out


def load_albums(root):
    with open(os.path.join(root, CUFED, "image_importance.json"), encoding="utf-8") as file:
        return json.load(file)


def image_path(root, name):
    folder = os.path.join(root, CUFED, "images", name.split("/")[0])
    stem = name.split("/")[1]
    for ext in (".jpg", ".jpeg", ".png"):
        path = os.path.join(folder, stem + ext)
        if os.path.exists(path):
            return path
    return None


def compute_signals(root, albums, vectors, query_vectors, cache):
    """{key: signals} for every photo of albums. The cache may hold a smaller run's
    photos (--albums, --target intent): the missing ones are computed and added."""
    out = {}
    if os.path.exists(cache):
        with open(cache, encoding="utf-8") as file:
            out = json.load(file)
    missing = [name for rows in albums.values() for _url, name, _score in rows if "cufed:" + name not in out]
    if not missing:
        return out
    matrices = {group: signals.query_matrix(group, query_vectors) for group in signals.QUERIES}
    for name in missing:
        key = "cufed:" + name
        values = {}
        path = image_path(root, name)
        if path:
            with open(path, "rb") as file:
                image = signals.grey(file.read(), EDGE)
            values["sharpness_tiles"] = signals.tile_sharpness(image)
            values.update(signals.exposure(image))
        if key in vectors:
            values.update(signals.vector_signals(vectors[key], matrices))
        out[key] = values
    os.makedirs(os.path.dirname(cache), exist_ok=True)
    with open(cache, "w", encoding="utf-8") as file:
        json.dump(out, file)
    return out


def read_scores(paths):
    """{key: {column: value}} merged from CSVs with a key column (later files win)."""
    import csv
    scores = {}
    for path in paths or ():
        with open(path, encoding="utf-8") as file:
            for row in csv.DictReader(file):
                values = scores.setdefault(row.pop("key"), {})
                values.update({c: float(v) if v else None for c, v in row.items()})
    return scores


def with_external(table, scores, signal, column):
    """A copy of the signal table whose `signal` is `column` of the external scores."""
    if not any(column in values for values in scores.values()):
        raise SystemExit(f"no column {column!r} in --scores")
    return {key: dict(values, **{signal: scores.get(key, {}).get(column)}) for key, values in table.items()}


def prepare(albums, vectors, table):
    """[(album, photos, importance)] with signals, vectors and K3 rarity filled in."""
    prepared = []
    for album, rows in sorted(albums.items()):
        photos, importance = select.album_photos(rows)
        for p in photos:
            p.signals = dict(table.get(p.key, {}))
            p.vector = vectors.get(p.key)
        present = [i for i, p in enumerate(photos) if p.vector is not None]
        if present:
            values = select.rarity(np.stack([photos[i].vector for i in present]).astype(np.float64))
            for i, value in zip(present, values, strict=True):
                photos[i].signals["rarity"] = value
        prepared.append((album, photos, importance))
    return prepared


def ranked_picks(photos, scores, lam):
    """V1's picks, then ranked best score first (the order NDCG reads)."""
    count = select.pick_count(len(photos))
    picks = select.pick(photos, scores, count=count, lam=lam)
    return sorted(picks, key=lambda i: -scores[i])


def top_share(picks, importance):
    k = len(picks)
    cutoff = sorted(importance, reverse=True)[k - 1]
    return sum(importance[i] >= cutoff for i in picks) / k


def evaluate(prepared, weights, lam):
    ndcg, share = [], []
    for _album, photos, importance in prepared:
        scores = select.photo_scores(photos, weights)
        picks = ranked_picks(photos, scores, lam)
        ndcg.append(select.ndcg(picks, importance))
        share.append(top_share(picks, importance))
    return float(np.mean(ndcg)), float(np.mean(share)), ndcg


def baselines(prepared, rng):
    even, rand = [], []
    for _album, photos, importance in prepared:
        count = select.pick_count(len(photos))
        picks = select.baseline_even(photos, count)
        rand_scores = []
        for _ in range(20):
            drawn = select.baseline_random(len(photos), count, rng)
            rng.shuffle(drawn)  # random picks shown in random order
            rand_scores.append(select.ndcg(drawn, importance))
        even.append(select.ndcg(picks, importance))  # evenly spaced, shown in capture order
        rand.append(float(np.mean(rand_scores)))
    return even, rand


def weight_grid(terms=TERMS):
    for combo in itertools.product(GRID, repeat=len(terms)):
        if any(combo):
            yield dict(zip(terms, combo, strict=True), people=0.0, eyes=0.0, feedback=0.0)


def cross_validate(prepared, lam, terms=TERMS):
    """Per fold: best weights on the other folds, then the score on this fold."""
    by_fold = {f: [a for a in prepared if fold_of(a[0]) == f] for f in range(FOLDS)}
    grid = list(weight_grid(terms))
    per_album, chosen = {}, []
    for fold in range(FOLDS):
        train = [a for f, albums in by_fold.items() if f != fold for a in albums]
        best = max(grid, key=lambda w: evaluate(train, w, lam)[0])
        chosen.append({t: best[t] for t in terms})
        _mean, _share, values = evaluate(by_fold[fold], best, lam)
        for (album, _p, _i), value in zip(by_fold[fold], values, strict=True):
            per_album[album] = value
    return per_album, chosen


def bootstrap_diff(a, b, rng, draws=2000):
    a, b = np.asarray(a), np.asarray(b)
    diffs = [float(np.mean(a[idx] - b[idx])) for idx in (rng.integers(0, len(a), len(a)) for _ in range(draws))]
    return float(np.mean(a - b)), float(np.percentile(diffs, 2.5)), float(np.percentile(diffs, 97.5))


def git_commit():
    try:
        return subprocess.run(["git", "rev-parse", "--short", "HEAD"], capture_output=True, text=True,  # noqa: S607  a development tool, git from PATH
                              check=False).stdout.strip()
    except OSError:
        return ""


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--model-dir", required=True)
    parser.add_argument("--aesthetic", default="prompt", help="prompt, or a column of --scores")
    parser.add_argument("--scores", nargs="*", help="CSVs of external scores (key column plus score columns)")
    parser.add_argument("--importance", help="a column of --scores added to K1 as a fifth term (e.g. learned)")
    parser.add_argument("--target", choices=("importance", "intent"), default="importance",
                        help="what picks are scored against: CUFED importance or AlbumBench intent ratings")
    parser.add_argument("--albumbench", default=os.path.join(datasets.ROOT, "albumbench"))
    parser.add_argument("--albums", type=int, default=0,
                        help="only the first N albums by sha256 of the name (a reproducible sample)")
    args = parser.parse_args()
    root = datasets.ROOT
    albums = load_albums(root)
    if args.target == "intent":
        albums = intent_albums(albums, args.albumbench)
    if args.albums:
        keep = sorted(albums, key=lambda a: hashlib.sha256(a.encode()).hexdigest())[:args.albums]
        albums = {a: albums[a] for a in keep}
    vectors = memories_data.cached_vectors(args.model_dir, "cufed")
    query_vectors = memories_data.load_npz(os.path.join(args.model_dir, "queries.npz"))
    table = compute_signals(root, albums, vectors, query_vectors, os.path.join(RUNS, "cufed-signals.json"))
    external = read_scores(args.scores)
    if args.aesthetic != "prompt":
        table = with_external(table, external, "aesthetic", args.aesthetic)
    terms = TERMS
    if args.importance:
        table = with_external(table, external, "importance", args.importance)
        terms = (*TERMS, "importance")
    prepared = prepare(albums, vectors, table)
    rng = np.random.default_rng(20261113)
    random.seed(20261113)
    even, rand = baselines(prepared, rng)
    order = [a[0] for a in prepared]
    start = {t: select.WEIGHTS[t] for t in TERMS}
    start_weights = dict(select.WEIGHTS, people=0.0, eyes=0.0, feedback=0.0)
    start_mean, start_share, start_values = evaluate(prepared, start_weights, select.LAMBDA)
    cv, chosen = cross_validate(prepared, select.LAMBDA, terms)
    cv_values = [cv[a] for a in order]
    # Lambda at the weights most folds chose.
    common = max(chosen, key=lambda c: sum(c == other for other in chosen))
    common_weights = dict(common, people=0.0, eyes=0.0, feedback=0.0)
    lambdas = {str(lam): evaluate(prepared, common_weights, lam)[:2] for lam in LAMBDAS}
    alone = dict.fromkeys(select.WEIGHTS, 0.0) | {"aesthetic": 1.0}
    alone_mean, alone_share, _values = evaluate(prepared, alone, select.LAMBDA)
    report = {
        "at": datetime.now(UTC).isoformat(timespec="seconds"), "commit": git_commit(),
        "aesthetic": args.aesthetic, "importance": args.importance, "target": args.target,
        "sample_albums": args.albums or None,
        "aesthetic_alone": {"ndcg": alone_mean, "top_share": alone_share},
        "albums": len(prepared), "photos": sum(len(p) for _a, p, _i in prepared),
        "with_vector": sum(p.vector is not None for _a, ps, _i in prepared for p in ps),
        "baselines": {"random_ndcg": float(np.mean(rand)), "even_ndcg": float(np.mean(even))},
        "start_weights": {"weights": start, "lambda": select.LAMBDA, "ndcg": start_mean, "top_share": start_share,
                          "vs_even": bootstrap_diff(start_values, even, rng),
                          "vs_random": bootstrap_diff(start_values, rand, rng)},
        "cross_validated": {"ndcg": float(np.mean(cv_values)), "chosen_per_fold": chosen, "per_album": cv,
                            "vs_even": bootstrap_diff(cv_values, even, rng),
                            "vs_random": bootstrap_diff(cv_values, rand, rng)},
        "lambda_scan": {"weights": common, "ndcg_and_top_share": lambdas},
    }
    os.makedirs(RUNS, exist_ok=True)
    name = "cufed-select" + ("" if args.aesthetic == "prompt" else f"-{args.aesthetic}") + (
        f"+{args.importance}" if args.importance else "") + ("-intent" if args.target == "intent" else "") + (
        f"-sample{args.albums}" if args.albums else "") + ".json"
    path = os.path.join(RUNS, name)
    with open(path, "w", encoding="utf-8") as file:
        json.dump(report, file, ensure_ascii=False, indent=1)
    print(json.dumps(report, ensure_ascii=False, indent=1))


if __name__ == "__main__":
    main()
