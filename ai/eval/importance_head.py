"""A linear importance head on the photo service's image vectors, trained on CUFED.

CUFED (Wang et al., CVPR 2016) rates every photo of 133 event albums for how
important it is to the event; five people rate each photo. The paper found
event-specific importance far ahead of generic aesthetic scores. This head is
the cheapest version that needs no new model on the NAS: a ridge regression
from the EmbeddingGemma image vector, which the photo service already stores
for every photo, to the photo's importance within its album. Importance is
turned into a percentile inside each album, so albums rated on different
scales weigh the same and the head learns which photo of an album matters
more, not which album was rated higher.

No album is ever scored by a head trained on it. Albums are split into five
folds by a hash of their name, and each fold is predicted by a head trained on
the other four. The ridge strength is chosen inside those four (mean
per-album Spearman on an inner fifth), never on the fold being scored. The
report gives, out of fold:

- the mean per-album Spearman correlation with the ratings;
- NDCG of the photos a story would show (pick_count of the album, best first)
  against the ratings, beside random picks (20 draws per album). The gain is the
  importance percentile the head is trained on (0-1). CUFED's raw ratings run
  from -2 to 2, and a negative gain can push NDCG below 0; the same numbers with
  the raw rating as gain are still reported as *_raw, because the album-memories
  experiment's tables use them. How far random picks score depends mostly on
  the gain, so only numbers with the same gain compare;
- a bootstrap interval over albums for head minus random.

    python -m eval.importance_head --vectors <cache directory> [--report <json>] [--export <npz>] [--scores <csv>]

<cache directory> is eval.embed's cache for the model and edge, after
`eval.embed --sets cufed`; the CUFED images and image_importance.json come from
the Hugging Face mirror Shawn-Huang/CUFED-AlbumBench under
$ANAS_DATASETS/cufed-albumbench. --export trains once on every album (the ridge
strength chosen the same way) and saves w, b and the strength; load_head and
predict apply it to any L2-normalised image vector.
"""

import argparse
import csv
import hashlib
import json
import math
import os

import numpy as np

from eval import datasets

CUFED = "cufed-albumbench"
FOLDS = 5
ALPHAS = (1.0, 10.0, 100.0, 1000.0)
MIN_PICKS, MAX_PICKS = 6, 20
RANDOM_DRAWS = 20
BOOTSTRAP_DRAWS = 2000


def fold_of(album):
    return int(hashlib.sha256(album.encode()).hexdigest()[:8], 16) % FOLDS


def load_albums(root=None):
    """{album: [[url, "<album>/<photo ID>", importance], ...]} as CUFED-AlbumBench ships it."""
    with open(os.path.join(root or datasets.ROOT, CUFED, "image_importance.json"), encoding="utf-8") as file:
        return json.load(file)


def image_jobs(root=None):
    """(key, path) of every CUFED image for eval.embed; key cufed:<album>/<photo ID>."""
    top = os.path.join(root or datasets.ROOT, CUFED, "images")
    albums = sorted(os.listdir(top)) if os.path.isdir(top) else []
    return [(f"cufed:{album}/{os.path.splitext(name)[0]}", os.path.join(top, album, name))
            for album in albums for name in sorted(os.listdir(os.path.join(top, album)))]


def percentiles(values):
    """Each value's percentile (0-1) within values; ties share their mean rank."""
    order = sorted(range(len(values)), key=lambda i: values[i])
    out = [0.5] * len(values)
    if len(values) < 2:
        return out
    i = 0
    while i < len(order):
        j = i
        while j + 1 < len(order) and values[order[j + 1]] == values[order[i]]:
            j += 1
        for k in range(i, j + 1):
            out[order[k]] = (i + j) / 2 / (len(values) - 1)
        i = j + 1
    return out


def album_rows(albums, vectors):
    """[(album, keys, X, y, importance)] for albums with at least two embedded photos;
    y is the importance percentile within the album, importance the raw rating."""
    rows = []
    for album, items in sorted(albums.items()):
        present = [(f"cufed:{name}", float(score)) for _url, name, score in items if f"cufed:{name}" in vectors]
        if len(present) < 2:
            continue
        keys = [key for key, _score in present]
        importance = [score for _key, score in present]
        rows.append((album, keys, np.stack([vectors[key] for key in keys]).astype(np.float64),
                     np.asarray(percentiles(importance), dtype=np.float64), importance))
    return rows


def gram(rows):
    """What every ridge strength shares on the stacked rows: centred X^T X and X^T y, and the means."""
    x = np.vstack([r[2] for r in rows])
    y = np.concatenate([r[3] for r in rows])
    mean_x, mean_y = x.mean(axis=0), y.mean()
    xc = x - mean_x
    return xc.T @ xc, xc.T @ (y - mean_y), mean_x, mean_y


def solve(stats, alpha):
    """Ridge weights and intercept from gram's result at one strength."""
    xtx, xty, mean_x, mean_y = stats
    w = np.linalg.solve(xtx + alpha * np.eye(len(xtx)), xty)
    return w, float(mean_y - mean_x @ w)


def fit(rows, alpha):
    """Ridge weights and intercept on the stacked rows."""
    return solve(gram(rows), alpha)


def spearman(a, b):
    """Rank correlation with tied values sharing their mean rank; 0 when either side is
    constant (one value, or all tied). Two distinct values give +1 or -1."""
    ra, rb = np.asarray(percentiles(list(a))), np.asarray(percentiles(list(b)))
    return float(np.corrcoef(ra, rb)[0, 1]) if ra.std() and rb.std() else 0.0


def choose_alpha(rows):
    """The strength with the best mean per-album Spearman on a held-out fifth of rows."""
    held = [r for r in rows if fold_of(r[0] + "#inner") == 0]
    train = [r for r in rows if fold_of(r[0] + "#inner") != 0]
    stats = gram(train)  # once per call: only these rows, never the held fifth

    def score(alpha):
        w, b = solve(stats, alpha)
        return np.mean([spearman(r[2] @ w + b, r[3]) for r in held])

    return max(ALPHAS, key=score)


def out_of_fold(rows):
    """{key: prediction} with every album predicted by a head not trained on it, and
    the strength each fold chose."""
    predictions, chosen = {}, []
    for fold in range(FOLDS):
        train = [r for r in rows if fold_of(r[0]) != fold]
        test = [r for r in rows if fold_of(r[0]) == fold]
        alpha = choose_alpha(train)
        chosen.append(alpha)
        w, b = fit(train, alpha)
        for _album, keys, x, _y, _importance in test:
            predictions.update(zip(keys, (x @ w + b).tolist(), strict=True))
    return predictions, chosen


def pick_count(candidates):
    """How many photos a story shows: about 2 sqrt(n), between 6 and 20."""
    return max(MIN_PICKS, min(MAX_PICKS, round(2 * math.sqrt(candidates))))


def ndcg(picked, gains):
    """NDCG of picked indexes, shown in that order; gains holds each photo's gain."""
    ideal = sorted(gains, reverse=True)[:len(picked)]

    def dcg(values):
        return sum(v / math.log2(rank + 2) for rank, v in enumerate(values))

    best = dcg(ideal)
    return dcg([gains[i] for i in picked]) / best if best > 0 else 0.0


def evaluate(rows, predictions, seed=0):
    """Per album: Spearman, and the NDCG of the head and of random picks (their mean) with
    the percentile as gain, then with the raw rating (*_raw) for the same picks."""
    rng = np.random.default_rng(seed)
    out = []
    for album, keys, _x, y, importance in rows:
        scores = [predictions[key] for key in keys]
        count = min(pick_count(len(keys)), len(keys))
        head = sorted(range(len(keys)), key=lambda i, scores=scores: -scores[i])[:count]
        drawn = [rng.permutation(len(keys))[:count].tolist() for _ in range(RANDOM_DRAWS)]
        row = {"album": album, "photos": len(keys), "spearman": spearman(scores, y)}
        for suffix, gains in (("", y.tolist()), ("_raw", importance)):
            row["ndcg" + suffix] = ndcg(head, gains)
            row["random" + suffix] = float(np.mean([ndcg(picks, gains) for picks in drawn]))
        out.append(row)
    return out


def bootstrap(differences, seed=0):
    """95% interval of the mean difference, resampling albums."""
    rng = np.random.default_rng(seed)
    values = np.asarray(differences)
    means = [values[rng.integers(0, len(values), len(values))].mean() for _ in range(BOOTSTRAP_DRAWS)]
    return float(np.percentile(means, 2.5)), float(np.percentile(means, 97.5))


def summary(albums, chosen):
    out = {"albums": len(albums), "photos": sum(a["photos"] for a in albums), "alpha_per_fold": chosen,
           "spearman": round(float(np.mean([a["spearman"] for a in albums])), 4)}
    for suffix in ("", "_raw"):
        difference = [a["ndcg" + suffix] - a["random" + suffix] for a in albums]
        low, high = bootstrap(difference)
        out |= {"ndcg_head" + suffix: round(float(np.mean([a["ndcg" + suffix] for a in albums])), 4),
                "ndcg_random" + suffix: round(float(np.mean([a["random" + suffix] for a in albums])), 4),
                "ndcg_head_minus_random" + suffix: round(float(np.mean(difference)), 4),
                "interval_95" + suffix: [round(low, 4), round(high, 4)]}
    return out


def export(rows, path):
    """Trains on every album and saves w, b, the chosen strength and the album count."""
    alpha = choose_alpha(rows)
    w, b = fit(rows, alpha)
    np.savez(path, w=w, b=np.float64(b), alpha=np.float64(alpha), albums=np.int64(len(rows)))
    return alpha


def load_head(path):
    with np.load(path) as data:
        return data["w"], float(data["b"])


def predict(head, vector):
    """The head's importance for one L2-normalised image vector; None without one."""
    if vector is None:
        return None
    w, b = head
    return float(np.asarray(vector, dtype=np.float64) @ w + b)


def main():
    from eval import embed  # imports MediaPipe's provider module, so only when run

    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--vectors", required=True, help="eval.embed's cache directory for the model and edge")
    parser.add_argument("--prefix", default="images", help="cache files to read: <prefix>*.npz (eval.embed writes images)")
    parser.add_argument("--report", help="write the per-album results and the summary here (.json)")
    parser.add_argument("--export", help="also train on every album and save the head here (.npz)")
    parser.add_argument("--scores", help="write the out-of-fold predictions as key,learned (.csv), "
                        "for memories_cufed --scores and memories_cufed_map")
    args = parser.parse_args()
    vectors = {k: v for k, v in embed.load_vectors(args.vectors, args.prefix).items() if k.startswith("cufed:")}
    rows = album_rows(load_albums(), vectors)
    if not rows:
        raise SystemExit(f"no CUFED vectors in {args.vectors}: run eval.embed --sets cufed first")
    predictions, chosen = out_of_fold(rows)
    albums = evaluate(rows, predictions)
    result = summary(albums, chosen)
    print(json.dumps(result, ensure_ascii=False))
    if args.report:
        with open(args.report, "w", encoding="utf-8") as file:
            json.dump({"summary": result, "albums": albums}, file, ensure_ascii=False, indent=1)
    if args.scores:
        with open(args.scores, "w", encoding="utf-8", newline="") as file:
            writer = csv.writer(file)
            writer.writerow(["key", "learned"])
            writer.writerows(sorted(predictions.items()))
    if args.export:
        print("exported head, alpha", export(rows, args.export))


if __name__ == "__main__":
    main()
