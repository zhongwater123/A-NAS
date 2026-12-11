"""Stage 4 of the album-memories experiment: the whole pipeline, day by day (development only).

For each camroll user, "today" is set to every day of the year after the
user's last photo, and the decided pipeline runs as the product would once a
day: filters -> recall (R1 events, R2 on this day; R3 needs a people library
and R4 calibrated labels, neither of which camroll has; R5 trips come from
memories_trips, read with --trips) -> K1 scores within the library -> S2 stacks
keep their best photo -> V1 picks -> K4 story score and quality line -> R6
overlap -> V2 daily limit, per-kind cooldown and per-story cooldown.

It reports, per user and overall, how many days show a story, how many stories
each kind produces, how many fall below the quality line, and what the shown
stories look like; and it writes the shown stories so people can judge them
(stage 6). It checks no invariant about hidden people, trash or other
libraries: camroll has none of those, and the team library is where E2 gate 1
is checked.

    python -m eval.memories_pipeline --signals <camroll-signals.csv> --stacks <camroll-stacks.json> --model-dir <cache>
        [--weights card|stage3] [--timing-floor 0.3] [--window DAYS] [--no-cross-day] [--trips <camroll-trips.json>]
        [--set photobench] [--standing]

The defaults are the decided cards. --weights stage3 uses the K1 weights
stage 3 chose on CUFED. --window and cross-day R6 are the two rule changes
stage 4 tried; the user adopted cross-day R6 on 2026-11-13, so it is on by
default and --no-cross-day gives the earlier rule. Results go to runs/memories/.

--set names the vector set (photobench for PhotoBench's albums; its runs are
prefixed photobench-). --standing skips the days and writes every trip story with
its picks, each dated on its anniversary in the year after the library's last
photo, so a test of the titles sees every trip (R5's PhotoBench retest).
"""

import argparse
import csv
import json
import math
import os
from collections import Counter, defaultdict
from datetime import date, datetime, timedelta

import numpy as np

from eval import (
    importance_head,
    memories_data,
    memories_layout as layout,
    memories_recall as recall,
    memories_select as select,
    memories_signals as signals,
)
from eval.memories_types import Photo

QUALITY_LINE = 0.4
DAILY_LIMIT = 3
KIND_COOLDOWN = {"on_this_day": 0, "event": 7, "trip": 60, "person": 21, "theme": 30}
STORY_COOLDOWN = 365
TIMING_SIGMA = 7.0
TIMING_FLOOR = 0.3
MIN_EVENT_PHOTOS = 6
MIN_ON_THIS_DAY = 3
# Owner review, round 1 (2026-12-07, B's analysis; the user handed the fixes to A).
# None keeps a rule off, so earlier runs reproduce; the team-library runs pass them.
MAX_COS = 0.95  # V1 hard line: no two picks closer than this (near copies were marked 照片重复)
# R2: a gap this long splits a day into scenes (照片不该放在一起). 3 h until 2026-12-09;
# an owner's recheck of the 1.5 h stories of her library (the library with most
# 照片不该放在一起 marks) found 31 of 34 right, against 25 of 30 known at 3 h.
SCENE_GAP_HOURS = 1.5
# R2 by time and content (2026-12-07): a gap of SCENE_SHORT hours or more splits
# when the photos change more than SCENE_RANK of the library's own within-day
# changes do; a gap of SCENE_LONG hours or more always splits. On the stage-2
# boundary labels it beats any fixed gap on both libraries (r1-scene-cut-sweep),
# F1 0.53 / 0.41 against 0.30 / 0.33 at 3 h, but it cuts more: camroll's on this
# day falls to 617 (675 at 3 h). An option for now; 3 h stays the rule.
SCENE_SHORT, SCENE_RANK, SCENE_LONG = 1.0, 0.6, 4.0
SCENE_K = 3  # photos each side whose mean vectors are compared (memories_boundaries.K)
SCENE_MIN_GAP = 1 / 3  # hours: the within-day gaps stage 2 asked about, and the scale's sample
S3_DOC_LINE = 0.72  # S3: document score at or above this leaves the photo out
MIN_SHOWN_PICKS = 3  # under the hard line a story with fewer picks is not shown
# R6 by shared photos: a story sharing any picked photo with one shown in the last
# SHARED_DAYS days (that day included) waits. An owner marked an event and the same
# day's on this day, sharing one photo, as the same memory twice (2026-12-09).
SHARED_DAYS = 7
RUNS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "runs", "memories")


def load_photos(table, vectors):
    """Photo records of camroll from B's signal table and the vector cache."""
    photos = defaultdict(list)
    for key, row in table.items():
        taken = row.get("taken_at")
        p = Photo(key=key, library=row.get("library") or key.split(":")[1].split("/")[0],
                  taken_at=datetime.fromisoformat(taken) if isinstance(taken, str) and taken else None,
                  vector=vectors.get(key))
        p.signals = {k: v for k, v in row.items() if isinstance(v, float) or v is None}
        p.lat, p.lon = row.get("lat"), row.get("lon")
        photos[p.library].append(p)
    return photos


def keep_best_of_stacks(photos, scores, stacks):
    """Indexes of photos that survive S2: every photo not in a stack, and the best
    K1 score of each stack."""
    index = {p.key: i for i, p in enumerate(photos)}
    dropped = set()
    for members in stacks:
        present = [index[k] for k in members if k in index]
        if len(present) > 1:
            best = max(present, key=lambda i: scores[i])
            dropped.update(i for i in present if i != best)
    return [i for i in range(len(photos)) if i not in dropped]


def timing(kind, anchor, today, floor=None, window=None):
    """K4's timing: 1 on the anchor's anniversary for events and trips, a Gaussian
    over the distance in days, never below the floor; 1 for on this day; 0.5 for
    kinds without a date. With `window`, an event or trip is shown only from its
    anniversary to `window` days after it (0 on other days). Without it, a story
    whose timing is above 0 is taken on the first quiet day, usually long before
    its anniversary, and the 365-day story cooldown then hides it on the day."""
    floor = TIMING_FLOOR if floor is None else floor
    if kind == "on_this_day":
        return 1.0
    if kind in ("event", "trip"):
        try:
            anniversary = anchor.replace(year=today.year)
        except ValueError:  # 29 February
            anniversary = anchor.replace(year=today.year, day=28)
        signed = (today - anniversary).days
        signed = signed - 365 if signed > 182 else signed + 365 if signed < -182 else signed
        distance = abs(signed)
        if window is not None and not 0 <= signed <= window:
            return 0.0  # wait for the anniversary; catch up within `window` days after it
        return max(floor, math.exp(-0.5 * (distance / TIMING_SIGMA) ** 2))
    return 0.5


def sharpness_median(photos):
    """K5's sharpness line: the median sharpness_tiles over the library's photos that
    have one; None (no line) when none has."""
    values = [v for v in (p.signals.get("sharpness_tiles") for p in photos)
              if isinstance(v, (int, float)) and math.isfinite(v)]
    return float(np.median(values)) if values else None


def build_story(kind, key, members, photos, scores, anchor, max_cos=None, phash_bits=None, burst=None,
                median_sharpness=None, protagonist=None):
    """A story dict from member indexes (already filtered and stacked), or None when
    the near-copy line (`max_cos`) leaves fewer than MIN_SHOWN_PICKS picks. The cover
    is K5's: `median_sharpness` is the library's (sharpness_median), worked out once,
    and a person story's `protagonist` must show on it."""
    members = sorted(members, key=lambda i: (photos[i].taken_at, photos[i].key))
    sub = [photos[i] for i in members]
    sub_scores = [scores[i] for i in members]
    picks_local = select.pick(sub, sub_scores, max_cos=max_cos, phash_bits=phash_bits, burst=burst)
    if max_cos is not None and len(picks_local) < MIN_SHOWN_PICKS:
        return None
    picks = [members[i] for i in picks_local]
    content = float(np.mean([scores[i] for i in picks]))
    cover = members[select.cover(sub, sub_scores, picks_local, protagonist=protagonist,
                                 median_sharpness=median_sharpness)]
    return {"kind": kind, "key": key, "anchor": anchor, "candidates": len(members),
            "picks": [photos[i].key for i in picks],
            "pick_index": picks, "cover": photos[cover].key, "content": content}


def visual_change(members, photos, j, k=SCENE_K):
    """1 - cosine of the mean vectors of up to `k` members before position `j` and
    `k` from it (members sorted by time); None when either side has no vector."""
    before = [photos[i].vector for i in members[max(0, j - k):j] if photos[i].vector is not None]
    after = [photos[i].vector for i in members[j:j + k] if photos[i].vector is not None]
    if not before or not after:
        return None
    a, b = np.mean(before, 0), np.mean(after, 0)
    return 1 - float(a @ b / (np.linalg.norm(a) * np.linalg.norm(b)))


def change_scale(photos):
    """The library's visual changes at every within-day gap of SCENE_MIN_GAP hours
    or more, sorted: a change is judged against the owner's own photos, since
    the same change line does not carry from one library to another."""
    days = defaultdict(list)
    for i, p in enumerate(photos):
        if p.taken_at is not None:
            days[recall.story_day(p.taken_at)].append(i)
    values = []
    for members in days.values():
        members.sort(key=lambda i: (photos[i].taken_at, photos[i].key))
        for j in range(1, len(members)):
            gap = (photos[members[j]].taken_at - photos[members[j - 1]].taken_at).total_seconds() / 3600
            if gap >= SCENE_MIN_GAP:
                change = visual_change(members, photos, j)
                if change is not None:
                    values.append(change)
    return np.sort(np.array(values, dtype=np.float64))


class ContentCut:
    """R2 by time and content: split at a gap of `long` hours or more, or of `short`
    hours or more where the visual change ranks at `rank` or above in `scale`.
    A gap without a change (no vectors, or no scale) splits at SCENE_GAP_HOURS."""

    def __init__(self, scale, short=SCENE_SHORT, rank=SCENE_RANK, long=SCENE_LONG):
        self.scale, self.short, self.rank, self.long = scale, short, rank, long

    def __call__(self, members, photos, j):
        gap = (photos[members[j]].taken_at - photos[members[j - 1]].taken_at).total_seconds() / 3600
        if gap >= self.long:
            return True
        if gap < self.short:
            return False
        change = visual_change(members, photos, j)
        if change is None or not len(self.scale):
            return gap >= SCENE_GAP_HOURS
        return np.searchsorted(self.scale, change, side="left") / len(self.scale) >= self.rank


def scenes(members, photos, gap_hours, cut=None):
    """Member indexes (sorted by capture time) split where two neighbours are at
    least `gap_hours` apart, or, with `cut` (a ContentCut), where it says so."""
    out = []
    for j, i in enumerate(members):
        if cut is not None:
            split = j > 0 and cut(members, photos, j)
        else:
            split = j > 0 and (photos[i].taken_at - photos[members[j - 1]].taken_at).total_seconds() >= gap_hours * 3600
        if out and not split:
            out[-1].append(i)
        else:
            out.append([i])
    return out


def one_scene(members, photos, scores, gap_hours, cut=None):
    """R2 on one day: the scene with the largest sum of K1 scores. Owners marked
    whole-day stories that jump from a station to a bar as 照片不该放在一起. A scene
    too small for a story is not topped up from another scene (the caller drops
    the day): on the 106 answers, topping up put back 4 of the 11 marked stories."""
    members = sorted(members, key=lambda i: (photos[i].taken_at, photos[i].key))
    return max(scenes(members, photos, gap_hours, cut), key=lambda g: sum(scores[i] for i in g))


def s3_reason(photo, doc_line=S3_DOC_LINE):
    """Why S3 leaves a photo out of memories, or None: memories_signals.screenshot()
    (any PNG, capture time or not, or a screenshot's file name; the signal table
    has no type or size, so the name alone), then the document score's hard line
    (a photo of a computer screen scored 0.727 in a story its owner marked)."""
    name = photo.key.rsplit("/", 1)[-1]
    if signals.screenshot(name, taken_at=photo.taken_at):
        return "png" if name.lower().endswith(".png") else "screenshot"
    document = photo.signals.get("document")
    if doc_line is not None and document is not None and document >= doc_line:
        return "document"
    return None


def drop_s3(photos, doc_line=S3_DOC_LINE):
    """(photos that may go into a memory, Counter of S3's reasons for the rest)."""
    kept, reasons = [], Counter()
    for p in photos:
        reason = s3_reason(p, doc_line)
        if reason:
            reasons[reason] += 1
        else:
            kept.append(p)
    return kept, reasons


def library_stories(photos, scores, keep, trips=(), max_cos=None, phash_bits=None, burst=None,
                    median_sharpness=None):
    """Every candidate story of one library that does not depend on today: R1
    events and R5 trips (memories_trips output for this library). R6 rule 5: an
    event wholly inside a trip's start and end is not a story of its own."""
    kept = [photos[i] for i in keep]
    by_key = {p.key: i for i, p in enumerate(photos)}
    kept_keys = {p.key for p in kept}
    spans = []
    stories = []
    for trip in trips:
        start, end = (datetime.fromisoformat(v) if isinstance(v, str) else v for v in (trip["start"], trip["end"]))
        spans.append((start, end))
        members = [by_key[k] for k in trip["photos"] if k in kept_keys and photos[by_key[k]].taken_at]
        if members:
            stories.append(build_story("trip", trip["key"], members, photos, scores, recall.story_day(start),
                                       max_cos, phash_bits, burst, median_sharpness))
    for event in recall.events(kept):
        if len(event) < MIN_EVENT_PHOTOS:
            continue
        if any(start <= event[0].taken_at and event[-1].taken_at <= end for start, end in spans):
            continue
        stories.append(build_story("event", recall.event_key(event), [by_key[p.key] for p in event], photos, scores,
                                   recall.story_day(event[0].taken_at), max_cos, phash_bits, burst,
                                   median_sharpness))
    return [story for story in stories if story is not None]


def add_importance(photos, head):
    """K1's importance term from the exported head (importance_head)."""
    for p in photos:
        p.signals["importance"] = importance_head.predict(head, p.vector)


def add_rarity(photos):
    """K3 within the library, for photos that have a vector."""
    present = [p for p in photos if p.vector is not None]
    if present:
        values = select.rarity(np.stack([p.vector for p in present]).astype(np.float64))
        for p, value in zip(present, values, strict=True):
            p.signals["rarity"] = value


def prepare(photos, weights, stacks, trips=(), max_cos=None, phash_bits=None, burst=None, median_sharpness=None):
    """(K1 scores, indexes kept after S2, every standing story) of one library;
    `median_sharpness` is K5's line (sharpness_median of the library)."""
    if weights.get("rarity"):
        add_rarity(photos)
    scores = select.photo_scores(photos, weights)
    keep = keep_best_of_stacks(photos, scores, stacks)
    return scores, keep, library_stories(photos, scores, keep, trips, max_cos, phash_bits, burst, median_sharpness)


def anniversary(anchor, year):
    """The anchor's day in `year` (29 February falls on the 28th)."""
    try:
        return anchor.replace(year=year)
    except ValueError:
        return anchor.replace(year=year, day=28)


def standing_entries(photos, weights, stacks, trips, start, kinds=("trip",), max_cos=None, phash_bits=None, burst=None):
    """Every standing story of the kinds, with its picks, as the daily log writes a
    shown one; "day" is its anniversary in start's year, the day the run would
    first show it. No daily limit, cooldown or quality line applies, so a test of
    the titles sees every trip (below_quality says which ones the line would drop)."""
    _scores, _keep, standing = prepare(photos, weights, stacks, trips, max_cos, phash_bits, burst,
                                       sharpness_median(photos))
    return [{"day": anniversary(story["anchor"], start.year).isoformat(), "kind": story["kind"], "key": story["key"],
             "score": None, "content": round(story["content"], 4), "below_quality": story["content"] < QUALITY_LINE,
             "candidates": story["candidates"], "picks": story["picks"], "cover": story["cover"]}
            for story in sorted(standing, key=lambda s: (s["anchor"], s["key"])) if story["kind"] in kinds]


def run_user(photos, weights, stacks, start, days, floor=None, window=None, cross_day=True, trips=(), exit=None,
             after_day=None, max_cos=None, scene_gap=None, scene_content=None, phash_bits=None, burst=None,
             shared_days=None, people_themes=False):
    """One library, `days` days from `start`. With `cross_day`, R6 also compares a
    candidate with every story shown in the last STORY_COOLDOWN days: one that
    shares half its picks with a shown story counts as already shown.
    K3 rarity is only worked out when K1 gives it a weight: it compares every
    photo with every other (n x n), about 3 GB at 20,000 photos (stage 7).
    `exit(story, today)` (memories_controls' gate for the app) returns the story as
    it may be shown, or None; every candidate passes it before R6 and V2, so a
    story the member's controls stop frees its slot. `after_day(today, scored,
    chosen)` lets the other surfaces take the day's stories (P1-1). `max_cos` is V1's
    near-copy line; with `scene_gap` (hours), on this day keeps one scene of the day;
    `scene_content` (short, rank, long) splits the scenes by time and content
    instead (ContentCut, against this library's change_scale). `phash_bits` adds
    V1's composition check to the near-copy line (photos need their pHash), `burst`
    (seconds, cosine) its burst check (select.near_copies). With `shared_days`, a
    story that shares a picked photo with one shown that day or in the days before
    it (fewer than `shared_days` days ago) is not shown that day. With
    `people_themes`, R3's person stories and R4's theme stories are recalled too
    (timing 0.5, no date anchor); the photo service runs them, and its tests compare
    the two (memories_daily_export).
    K5's sharpness line is the library's median, worked out once for every story."""
    median = sharpness_median(photos)
    scores, keep, standing = prepare(photos, weights, stacks, trips, max_cos, phash_bits, burst, median)
    kept = [photos[i] for i in keep]
    # R2's candidates by (month, day), built once: each day reads its own instead of
    # filtering and sorting the library again.
    by_day = recall.on_this_day_index(kept)
    by_key = {p.key: i for i, p in enumerate(photos)}
    cut = ContentCut(change_scale(photos), *scene_content) if scene_content is not None else None
    last_kind, last_story, shown_days, log, recent = {}, {}, 0, [], []
    produced, below = Counter(), defaultdict(set)  # below: distinct stories under the quality line
    for offset in range(days):
        today = start + timedelta(days=offset)
        candidates = []
        for year, members in recall.on_this_day(kept, today, by_day).items():
            if len(members) >= MIN_ON_THIS_DAY:
                indexes = [by_key[p.key] for p in members]
                if scene_gap is not None or cut is not None:
                    indexes = one_scene(indexes, photos, scores, scene_gap, cut)
                    if len(indexes) < MIN_ON_THIS_DAY:
                        continue
                story = build_story("on_this_day", recall.on_this_day_key(today, year), indexes, photos, scores,
                                    today, max_cos, phash_bits, burst, median)
                if story is not None:
                    candidates.append(story)
        # Events and trips wait a year.
        candidates += [story for story in standing if (today - story["anchor"]).days >= 365]
        if people_themes:
            for found in recall.person_stories(kept, today) + recall.theme_stories(kept, today):
                story = build_story(found["kind"], found["key"], [by_key[p.key] for p in found["photos"]], photos,
                                    scores, today, max_cos, phash_bits, burst, median, protagonist=found.get("protagonist"))
                if story is not None:
                    candidates.append(story)
        scored = []
        for story in candidates:
            last = last_story.get(story["key"])
            fresh = 0.0 if last is not None and (today - last).days < STORY_COOLDOWN else 1.0
            if cross_day and fresh and recall.shown_recently(story["picks"], recent, today, STORY_COOLDOWN):
                fresh = 0.0
            if shared_days and fresh and shares_photo(story["picks"], recent, today, shared_days):
                fresh = 0.0
            value = story["content"] * timing(story["kind"], story["anchor"], today, floor, window) * fresh
            if story["content"] < QUALITY_LINE:
                below[story["kind"]].add(story["key"])
                continue
            if value > 0:
                scored.append(dict(story, score=value))
        offered = scored
        if exit is not None:
            offered = [s for s in (exit(story, today) for story in scored) if s is not None]
        kept_today, dropped = recall.dedupe(offered)
        chosen, kinds_today = [], set()
        for story in sorted(kept_today, key=lambda s: -s["score"]):
            kind = story["kind"]
            if kind in kinds_today or len(chosen) >= DAILY_LIMIT:
                continue
            if kind in last_kind and (today - last_kind[kind]).days < KIND_COOLDOWN[kind]:
                continue
            if shared_days and shares_photo(story["picks"], [(today, other["picks"]) for other in chosen], today,
                                            shared_days):
                continue
            chosen.append(story)
            kinds_today.add(kind)
        for story in chosen:
            last_kind[story["kind"]] = today
            last_story[story["key"]] = today
            recent.append((today, story["picks"]))
            produced[story["kind"]] += 1
            log.append({"day": today.isoformat(), "kind": story["kind"], "key": story["key"],
                        "score": round(story["score"], 4), "content": round(story["content"], 4),
                        "candidates": story["candidates"], "picks": story["picks"], "cover": story["cover"]})
        # R6: a story dropped for overlapping a shown one shares its cooldown.
        for story in dropped:
            if any(recall.overlap(story["picks"], other["picks"]) >= recall.OVERLAP for other in chosen):
                last_story[story["key"]] = today
        shown_days += bool(chosen)
        if after_day is not None:
            after_day(today, sorted(scored, key=lambda s: -s["score"]), chosen)
    return {"photos": len(photos), "after_stacks": len(keep),
            "events": sum(s["kind"] == "event" for s in standing), "trips": sum(s["kind"] == "trip" for s in standing),
            "days": days, "days_with_story": shown_days, "shown_by_kind": dict(produced),
            "below_quality_by_kind": {kind: len(keys) for kind, keys in below.items()}}, log


def simulation_start(photos):
    """January 1 after the library's last capture time; None if no photo has one."""
    dated = [p.taken_at for p in photos if p.taken_at]
    return date(max(dated).year + 1, 1, 1) if dated else None


def shares_photo(picks, shown, today, days):
    """Whether a story shares a picked photo with one of `shown` ([(day, picks)])
    shown fewer than `days` days before `today`."""
    picks = set(picks)
    return any((today - day).days < days and picks & set(other) for day, other in shown)


def read_blocked(path):
    """S7's blocked photo keys (memories_nsfw block -> s7-blocked.csv, the user 2026-11-18)."""
    with open(path, encoding="utf-8", newline="") as file:
        return {row["key"] for row in csv.DictReader(file)}


def drop_blocked(photos, blocked):
    """The photos that may go into a memory: a blocked one is never recalled, picked
    or shown (it stays in the library; only memories leave it out)."""
    return [p for p in photos if p.key not in blocked]


def read_stacks(path):
    """B's S2 stacks (camroll-stacks.json) as {user: [[photo key, ...], ...]}."""
    with open(path, encoding="utf-8") as file:
        stack_data = json.load(file)
    by_user = defaultdict(list)
    for members in (stack_data.values() if isinstance(stack_data, dict) else stack_data):
        members = members.get("members", members) if isinstance(members, dict) else members
        if members:
            by_user[members[0].split(":")[1].split("/")[0]].append(members)
    return by_user


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--signals", required=True)
    parser.add_argument("--stacks", required=True)
    parser.add_argument("--model-dir", required=True)
    parser.add_argument("--weights", default="card", choices=("card", "stage3", "handset"))
    parser.add_argument("--head", help="exported importance head (.npz); without it importance is neutral")
    parser.add_argument("--overwrite", action="store_true", help="replace an existing run of the same name")
    parser.add_argument("--timing-floor", type=float, default=TIMING_FLOOR)
    parser.add_argument("--window", type=int, default=None, help="days after the anniversary")
    parser.add_argument("--cross-day", action=argparse.BooleanOptionalAction, default=True,
                        help="R6 against stories shown in the last year (default on)")
    parser.add_argument("--trips", help="memories_trips output (camroll-trips.json); without it, no trip stories")
    parser.add_argument("--blocked", help="S7's blocked photos (s7-blocked.csv); they never enter a memory")
    parser.add_argument("--max-cos", type=float, nargs="?", const=MAX_COS, default=None,
                        help=f"V1 near-copy hard line (bare flag: {MAX_COS})")
    parser.add_argument("--scene-gap", type=float, nargs="?", const=SCENE_GAP_HOURS, default=None,
                        help=f"on this day keeps one scene; hours that split scenes (bare flag: {SCENE_GAP_HOURS})")
    parser.add_argument("--scene-content", type=float, nargs="*", default=None, metavar="SHORT RANK LONG",
                        help=f"on this day keeps one scene split by time and content (bare flag: "
                             f"{SCENE_SHORT:g} {SCENE_RANK:g} {SCENE_LONG:g})")
    parser.add_argument("--phash", metavar="FILE",
                        help=f"memories_layout's pHash table: with --max-cos, two picks whose hashes differ in at "
                             f"most {layout.PHASH_BITS} bits are near copies too")
    parser.add_argument("--burst", action="store_true",
                        help=f"with --max-cos, two picks taken at most {select.BURST_SECONDS} s apart whose cosine "
                             f"is above {select.BURST_COS} are near copies too")
    parser.add_argument("--shared", type=int, nargs="?", const=SHARED_DAYS, default=None, metavar="DAYS",
                        help=f"R6 by shared photos: a story sharing a picked photo with one shown in the last "
                             f"DAYS days waits (bare flag: {SHARED_DAYS})")
    parser.add_argument("--s3", type=float, nargs="?", const=S3_DOC_LINE, default=None, metavar="DOC_LINE",
                        help=f"S3: leave out PNGs, screenshot names and document scores at or above the line "
                             f"(bare flag: {S3_DOC_LINE})")
    parser.add_argument("--set", default="camroll", help="vector set in --model-dir (camroll, photobench)")
    parser.add_argument("--standing", action="store_true",
                        help="write every standing trip story with its picks instead of running the days")
    args = parser.parse_args()
    if args.scene_content is not None:
        if args.scene_content and len(args.scene_content) != 3:
            parser.error("--scene-content takes SHORT RANK LONG, or nothing for the defaults")
        args.scene_content = tuple(args.scene_content) or (SCENE_SHORT, SCENE_RANK, SCENE_LONG)
    if args.phash and args.max_cos is None:
        parser.error("--phash is part of V1's hard line: pass --max-cos with it")
    blocked = read_blocked(args.blocked) if args.blocked else set()
    hashes = {}
    if args.phash:
        with open(args.phash, encoding="utf-8") as file:
            hashes = {key: int(value, 16) for key, value in json.load(file).items()}
    phash_bits = layout.PHASH_BITS if args.phash else None
    if args.burst and args.max_cos is None:
        parser.error("--burst is part of V1's hard line: pass --max-cos with it")
    burst = (select.BURST_SECONDS, select.BURST_COS) if args.burst else None
    table = signals.read_table(args.signals)
    vectors = memories_data.cached_vectors(args.model_dir, args.set)
    stacks_by_user = read_stacks(args.stacks)
    trips_by_user = {}
    if args.trips:
        with open(args.trips, encoding="utf-8") as file:
            trips_by_user = json.load(file)
    weights = dict(select.WEIGHTS)
    if args.weights == "stage3":  # stage 3's CUFED weights before the importance head
        weights.update(importance=0.0, sharpness=0.2, exposure=0.0, aesthetic=0.3, rarity=0.0, feedback=0.05)
    elif args.weights == "handset":  # the first hand-set weights
        weights.update(importance=0.0, sharpness=0.2, exposure=0.1, aesthetic=0.15, rarity=0.1, feedback=0.05)
    head = importance_head.load_head(args.head) if args.head else None
    report, all_logs = {"weights": weights, "timing_floor": args.timing_floor, "window": args.window,
                        "cross_day": args.cross_day, "max_cos": args.max_cos, "scene_gap": args.scene_gap,
                        "scene_content": args.scene_content, "phash_bits": phash_bits, "burst": burst, "shared_days": args.shared,
                        "s3": args.s3,
                        "users": {}}, []
    for user, photos in sorted(load_photos(table, vectors).items()):
        photos = drop_blocked(photos, blocked)
        for p in photos:
            p.phash = hashes.get(p.key)
        if args.s3 is not None:
            photos, s3_out = drop_s3(photos, args.s3)
            report.setdefault("s3_out", {})[user] = dict(s3_out)
        if head is not None:
            add_importance(photos, head)
        start = simulation_start(photos)
        if start is None:  # every dated photo was filtered out: nothing to simulate
            report.setdefault("no_dates", []).append(user)
            continue
        if args.standing:
            all_logs.extend(dict(entry, user=user) for entry in standing_entries(
                photos, weights, stacks_by_user.get(user, []), trips_by_user.get(user, []), start,
                max_cos=args.max_cos, phash_bits=phash_bits, burst=burst))
            continue
        summary, log = run_user(photos, weights, stacks_by_user.get(user, []), start, 365, args.timing_floor,
                                args.window, args.cross_day, trips_by_user.get(user, []),
                                max_cos=args.max_cos, scene_gap=args.scene_gap,
                                scene_content=args.scene_content, phash_bits=phash_bits, burst=burst,
                                shared_days=args.shared)
        report["users"][user] = summary
        all_logs.extend(dict(entry, user=user) for entry in log)
    os.makedirs(RUNS, exist_ok=True)
    rules = (f"-s3doc{args.s3:g}" if args.s3 is not None else "") + (
        f"-cos{args.max_cos:g}" if args.max_cos is not None else "") + (
        f"-ph{phash_bits}" if phash_bits is not None else "") + (
        f"-burst{burst[0]}s{burst[1]:g}" if burst is not None else "") + (
        f"-share{args.shared}" if args.shared else "") + (
        f"-gap{args.scene_gap:g}" if args.scene_gap is not None else "") + (
        "-scene{:g},{:g},{:g}".format(*args.scene_content) if args.scene_content is not None else "")
    prefix = "" if args.set == "camroll" else f"{args.set}-"
    if args.standing:
        path = os.path.join(RUNS, f"{prefix}standing-trips-{args.weights}" + ("-head" if args.head else "")
                            + ("-s7" if args.blocked else "") + rules + ".json")
        if not args.overwrite and os.path.exists(path):
            raise SystemExit(f"{path} exists; pass --overwrite to replace it")
        with open(path, "w", encoding="utf-8") as file:
            json.dump(all_logs, file, ensure_ascii=False, indent=1)
        print(f"{len(all_logs)} trip stories -> {path}")
        return
    users = report["users"].values()
    report["overall"] = {
        "users": len(report["users"]),
        "share_of_days_with_story": float(np.mean([u["days_with_story"] / u["days"] for u in users])),
        "shown_by_kind": dict(sum((Counter(u["shown_by_kind"]) for u in users), Counter())),
        "below_quality_by_kind": dict(sum((Counter(u["below_quality_by_kind"]) for u in users), Counter())),
        "events_per_user": float(np.mean([u["events"] for u in users])),
        "trips_per_user": float(np.mean([u["trips"] for u in users])),
    }
    name = prefix + f"pipeline-{args.weights}-floor{args.timing_floor:g}" + (f"-window{args.window}" if args.window else "") + (
        "" if args.cross_day else "-nocrossday") + ("-trips" if args.trips else "") + ("-head" if args.head else "") + (
        "-s7" if args.blocked else "") + rules
    # Other work reads these files (stage 5 built its review pages from one): never replace
    # a run silently. 2026-11-16 a rerun under the same name moved stage 5's key photos.
    if not args.overwrite and any(os.path.exists(os.path.join(RUNS, name + s)) for s in (".json", "-shown.json")):
        raise SystemExit(f"{name} exists in {RUNS}; pass --overwrite to replace it")
    with open(os.path.join(RUNS, name + ".json"), "w", encoding="utf-8") as file:
        json.dump(report, file, ensure_ascii=False, indent=1)
    with open(os.path.join(RUNS, name + "-shown.json"), "w", encoding="utf-8") as file:
        json.dump(all_logs, file, ensure_ascii=False)
    print(json.dumps(report["overall"], ensure_ascii=False, indent=1))


if __name__ == "__main__":
    main()
