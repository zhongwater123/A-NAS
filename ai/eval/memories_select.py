"""Scoring and picking for the album-memories offline experiment (development only).

The cards as decided (docs/research/photo-memories-offline-experiment.md,
section 40 个点; the product decisions in docs/decisions/2026-11-12-photo-memories-offline-decisions.md):

- K1 photo score: each signal turned into its percentile within the library,
  then a weighted sum; a signal not computed counts as 0.5.
- K2 people: 1 - exp(-sum over faces of identity x size x centring).
- K5 cover: the best-scoring pick with nobody's eyes closed, sharpness at least
  the library median, aspect ratio between 1:2 and 2:1, and in a person story
  the person's face at least 64 px wide; otherwise the best pick.
- V1 picking: greedy MMR (lambda 0.7) on the photo score and vector cosine,
  after one photo from each non-empty time bucket; 6 to 20 picks, twice the
  square root of the candidates; shown in capture order.

CUFED (its Hugging Face mirror, 133 test albums with per-photo importance)
is where the weights and lambda are checked: NDCG@k of the picks against the
importance scores, beside random and evenly-spaced-in-time picks.
"""

import math

import numpy as np

# V1's 6-20 picks: one definition, the importance head's evaluation and the picking here.
from eval.importance_head import MAX_PICKS, MIN_PICKS, pick_count
from eval.memories_types import Photo

# K1 weights (docs/decisions/2026-11-12-photo-memories-offline-decisions.md,
# 2026-11-16, from stage 3 on CUFED and AlbumBench): the
# "importance" head (importance_head, a ridge on the image vector) replaces the
# aesthetic term, which no aesthetic model beat (S6 off in the first version);
# exposure is a hard line only (S1) and rarity is left to V1's MMR and time
# buckets, so both weigh 0. "feedback" has no data offline and stays neutral.
# The hand-set starting weights were sharpness .20, exposure .10, eyes .10,
# aesthetic .15, people .30, rarity .10, feedback .05.
WEIGHTS = {"people": 0.30, "importance": 0.40, "sharpness": 0.10, "eyes": 0.10, "feedback": 0.10,
           "aesthetic": 0.0, "exposure": 0.0, "rarity": 0.0}
NEUTRAL = 0.5
# Signals where lower raw values are better: their percentile is flipped.
LOWER_IS_BETTER = frozenset({"exposure", "eyes"})
SHOWN_PENALTY = 0.2
IDENTITY = {"named": 1.0, "placed": 0.3, "unplaced": 0.1}
FACE_FULL = 0.05  # a face covering 5% of the picture counts fully
PET_FULL = 0.15
MIN_FACE_PX = 64  # on the product's 1600 px rendering
ANALYSED_LONG_SIDE = 1600


def min_face_px(photo):
    """K2/K5's 64 px face width, scaled to the size the photo was analysed at: 64 px
    on 1600 px is 4% of the long side, so 20 px on camroll's 500 px images. S4's
    eye check keeps its own rule (a 20 px face is too small to read eyes)."""
    long_side = max(photo.width, photo.height)
    return MIN_FACE_PX if not long_side else MIN_FACE_PX * long_side / ANALYSED_LONG_SIDE
LAMBDA = 0.7
# Burst check of V1's hard line: two photos taken this close in time are near copies at a
# lower cosine. Every pair owners marked 照片重复 (8, team library to 2026-12-09) was
# taken 1-13 s apart at cosine 0.920-0.966. 10 s / 0.93 (S2 precision 0.866) caught
# 7; the 8th, 13 s at 0.920, an owner marked on 2026-12-09. At 15 s / 0.91 all 8 are
# caught; on the S2 pairs (neighbouring camroll photos marked same moment or not) the
# line holds 100 pairs, 81 the same moment (precision 0.81), and it reaches 18 of the
# 100 owner-rated stories nobody marked (12 at 10 s / 0.93): it drops a photo there.
BURST_SECONDS = 15
BURST_COS = 0.91


def percentiles(values):
    """Each value's percentile (0-1, ties share the mean rank) among the values that
    are not None; None stays None."""
    present = [(v, i) for i, v in enumerate(values) if v is not None]
    out = [None] * len(values)
    if not present:
        return out
    if len(present) == 1:
        out[present[0][1]] = 0.5
        return out
    ranks = {}
    order = sorted(present)
    i = 0
    while i < len(order):
        j = i
        while j + 1 < len(order) and order[j + 1][0] == order[i][0]:
            j += 1
        mean_rank = (i + j) / 2
        for k in range(i, j + 1):
            ranks[order[k][1]] = mean_rank / (len(order) - 1)
        i = j + 1
    for index, rank in ranks.items():
        out[index] = rank
    return out


def people_score(photo, protagonist=None):
    """K2: 0-1. Only faces at least MIN_FACE_PX wide count; in a person story only
    the protagonist counts."""
    area = max(photo.width * photo.height, 1)
    total = 0.0
    smallest = min_face_px(photo)
    for face in photo.faces:
        x, y, w, h = face.box
        if face.hidden or w < smallest:
            continue
        if protagonist is not None and face.person != protagonist:
            continue
        identity = IDENTITY["named"] if face.named else IDENTITY["placed"] if face.person else IDENTITY["unplaced"]
        full = PET_FULL if face.kind in ("cat", "dog") else FACE_FULL
        size = min(1.0, (w * h) / (full * area))
        cx, cy = x + w / 2, y + h / 2
        half_diagonal = math.hypot(photo.width, photo.height) / 2 or 1.0
        off_centre = min(1.0, math.hypot(cx - photo.width / 2, cy - photo.height / 2) / half_diagonal)
        total += identity * size * (1 - 0.5 * off_centre)
    return 1 - math.exp(-total)


def k1_inputs(signals):
    """K1's raw inputs from the names memories_signals writes: subject sharpness is
    the best 4x4 tile (S1), exposure the share of blown plus crushed pixels (S1),
    eyes the share of countable faces with both eyes closed (S4). Any input whose
    parts are missing is None (D2: neutral, not zero)."""
    high, low = signals.get("clipped_high"), signals.get("clipped_low")
    return {"sharpness": signals.get("sharpness_tiles"),
            "exposure": None if high is None or low is None else high + low,
            "eyes": signals.get("closed_share"),
            "aesthetic": signals.get("aesthetic"),
            "rarity": signals.get("rarity"),
            "feedback": signals.get("feedback"),
            "importance": signals.get("importance")}  # importance_head.predict


def photo_scores(photos, weights=WEIGHTS, shown=frozenset(), protagonist=None):
    """K1 for every photo of one library (percentiles are taken among these photos).
    Raw signals come from photo.signals through k1_inputs; "people" is computed here."""
    inputs = [k1_inputs(p.signals) for p in photos]
    raw = {name: [i.get(name) for i in inputs] for name in weights if name != "people"}
    raw["people"] = [people_score(p, protagonist) for p in photos]
    scaled = {}
    for name, values in raw.items():
        pct = percentiles(values)
        if name in LOWER_IS_BETTER:
            pct = [None if v is None else 1 - v for v in pct]
        scaled[name] = [NEUTRAL if v is None else v for v in pct]
    scores = []
    for i, photo in enumerate(photos):
        s = sum(weights[name] * scaled[name][i] for name in weights)
        if photo.key in shown:
            s -= SHOWN_PENALTY
        scores.append(s)
    return scores


def rarity(vectors, k=10):
    """K3: 1 - the mean cosine of each photo to its k most similar other photos of
    the same library (rows of an L2-normalised matrix); with fewer than two photos
    there is nothing to compare and every value is None."""
    n = len(vectors)
    if n < 2:
        return [None] * n
    similarity = vectors @ vectors.T
    np.fill_diagonal(similarity, -np.inf)
    k = min(k, n - 1)
    nearest = -np.sort(-similarity, axis=1)[:, :k]
    return (1 - nearest.mean(axis=1)).tolist()


def time_buckets(photos, buckets):
    """Index lists of photos in `buckets` equal spans of capture time (photos sorted)."""
    if not photos:
        return []
    start, end = photos[0].taken_at, photos[-1].taken_at
    span = (end - start).total_seconds() or 1.0
    groups = [[] for _ in range(buckets)]
    for i, p in enumerate(photos):
        b = min(buckets - 1, int((p.taken_at - start).total_seconds() / span * buckets))
        groups[b].append(i)
    return [g for g in groups if g]


def mmr(scores, vectors, count, lam=LAMBDA, seed=(), max_cos=None, near=None):
    """Greedy MMR: start from `seed` (or the best score), then add the photo with the
    largest lam * score - (1 - lam) * max cosine to a chosen photo. Vectors are rows
    of an L2-normalised matrix; a photo without a vector has a zero row. With
    `max_cos`, a photo whose cosine to a chosen one is above it is never added
    (a hard line; MMR's penalty alone lets near-copies through), so fewer than
    `count` may come back. `near` (a boolean matrix, near_copies) replaces that
    line when given."""
    scores = np.asarray(scores, dtype=np.float64)
    chosen = list(seed) or [int(np.argmax(scores))]
    similarity = vectors @ vectors.T
    if near is None and max_cos is not None:
        near = similarity > max_cos
    while len(chosen) < min(count, len(scores)):
        closest = similarity[:, chosen].max(axis=1)
        value = lam * scores - (1 - lam) * closest
        value[chosen] = -np.inf
        if near is not None:
            value[near[:, chosen].any(axis=1)] = -np.inf
        if not np.isfinite(value).any():
            break
        chosen.append(int(np.argmax(value)))
    return chosen


def vector_matrix(photos):
    dims = next((len(p.vector) for p in photos if p.vector is not None), 1)
    return np.stack([p.vector if p.vector is not None else np.zeros(dims) for p in photos]).astype(np.float64)


def near_copies(photos, vectors, max_cos, phash_bits=None, burst=None):
    """V1's hard line as a boolean matrix: two photos are near copies when their vector
    cosine is above `max_cos`, or, with `phash_bits`, when their pHashes differ in at
    most that many bits (memories_layout; a photo without a hash is never a copy by it),
    or, with `burst` = (seconds, cosine), when they were taken at most that many seconds
    apart and their cosine is above that lower line (BURST_SECONDS, BURST_COS)."""
    similarity = vectors @ vectors.T
    near = similarity > max_cos
    if burst is not None:
        seconds, line = burst
        for i, a in enumerate(photos):
            for j in range(i + 1, len(photos)):
                b = photos[j]
                if (a.taken_at and b.taken_at and similarity[i, j] > line
                        and abs((a.taken_at - b.taken_at).total_seconds()) <= seconds):
                    near[i, j] = near[j, i] = True
    if phash_bits is not None:
        hashes = [p.phash for p in photos]
        for i, a in enumerate(hashes):
            if a is None:
                continue
            for j in range(i + 1, len(hashes)):
                b = hashes[j]
                if b is not None and bin(a ^ b).count("1") <= phash_bits:
                    near[i, j] = near[j, i] = True
    return near


def pick(photos, scores, count=None, lam=LAMBDA, buckets=None, max_cos=None, phash_bits=None, burst=None):
    """V1: indexes of the picked photos (photos sorted by capture time), in capture order.
    With `max_cos`, no two picks are near copies (near_copies; `phash_bits` adds the
    composition check, `burst` the burst check): the time buckets' seeds are kept best score first and a seed
    too close to a kept one is left out."""
    count = count or pick_count(len(photos))
    if len(photos) <= count and max_cos is None:
        return list(range(len(photos)))
    count = min(count, len(photos))
    buckets = buckets or max(1, count // 2)
    seed = [max(group, key=lambda i: scores[i]) for group in time_buckets(photos, buckets)][:count]
    vectors = vector_matrix(photos)
    near = None
    if max_cos is not None:
        near = near_copies(photos, vectors, max_cos, phash_bits, burst)
        kept = []
        for i in sorted(seed, key=lambda i: -scores[i]):
            if not any(near[i, j] for j in kept):
                kept.append(i)
        seed = kept
    chosen = mmr(scores, vectors, count, lam, seed, max_cos, near)
    return sorted(chosen)


def cover(photos, scores, picks, protagonist=None, median_sharpness=None):
    """K5: the index of the cover among picks."""
    def ok(i):
        p = photos[i]
        blinked = p.signals.get("any_closed") or any(
            f.blink is not None and f.blink >= 0.5 for f in p.faces if not f.hidden)
        sharp = p.signals.get("sharpness_tiles")
        if blinked or (median_sharpness is not None and sharp is not None and sharp < median_sharpness):
            return False
        if p.width and p.height and not 0.5 <= p.width / p.height <= 2:
            return False
        if protagonist is not None:
            return any(f.person == protagonist and f.box[2] >= min_face_px(p) for f in p.faces)
        return True
    ranked = sorted(picks, key=lambda i: -scores[i])
    return next((i for i in ranked if ok(i)), ranked[0])


def ndcg(picked, importance, k=None):
    """NDCG@k of picked indexes (in the order they would be shown best-first) against
    ground-truth importance (higher is better), with gain = importance as given:
    CUFED's raw ratings run from -2 to 2, so a poor pick can score below 0."""
    k = k or len(picked)
    gains = [importance[i] for i in picked[:k]]
    ideal = sorted(importance, reverse=True)[:k]
    def dcg(values):
        return sum(v / math.log2(r + 2) for r, v in enumerate(values))
    best = dcg(ideal)
    return dcg(gains) / best if best > 0 else 0.0


def baseline_even(photos, count):
    """Evenly spaced in capture order."""
    n = len(photos)
    if n <= count:
        return list(range(n))
    return sorted({round(i * (n - 1) / (count - 1)) for i in range(count)})


def baseline_random(n, count, rng):
    return sorted(rng.choice(n, size=min(n, count), replace=False).tolist())


def album_photos(rows):
    """CUFED rows [(url, "album/photo_id", importance), ...] in the album's
    chronological order (the mirror's image_importance.json keeps that order) as
    Photo records with a synthetic, strictly increasing capture time, plus the
    importance list. Vectors and signals are filled in by the caller."""
    from datetime import datetime, timedelta
    start = datetime(2000, 1, 1)
    photos = [Photo(key="cufed:" + name, library=name.split("/")[0], taken_at=start + timedelta(minutes=i))
              for i, (_url, name, _score) in enumerate(rows)]
    return photos, [float(score) for _url, _name, score in rows]


__all__ = ["MAX_PICKS", "MIN_PICKS", "WEIGHTS", "album_photos", "baseline_even", "baseline_random", "cover", "mmr", "ndcg", "people_score",
           "percentiles", "photo_scores", "pick", "pick_count", "time_buckets"]
