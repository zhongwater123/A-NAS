"""Recall for the album-memories offline experiment: candidate stories (development only).

The cards as decided (docs/research/photo-memories-offline-experiment.md,
section 40 个点; the product decisions in docs/decisions/2026-11-12-photo-memories-offline-decisions.md):

- R1 events: sort by capture time, cut where two neighbours are at least a gap
  apart (6 hours to start with); PhotoTOC's adaptive gap is the comparison.
- R2 on this day: past years' same month and day, one story a year, the day
  starting at 04:00 local time, 29 February folded into 28 February.
- R6 overlap: stories stay separate; on one day only the highest-priority of
  any two whose picks overlap by half or more (intersection over union) is shown.

Photos without a capture time take no part in time-based recall (D2).
The thresholds here are starting values; this experiment is what sets them.
"""

import itertools
import math
from datetime import datetime, timedelta

from eval.memories_types import Photo

EVENT_GAP = timedelta(hours=6)
DAY_STARTS = timedelta(hours=4)
PHOTOTOC_WINDOW = 10
PHOTOTOC_K = math.log(17)
OVERLAP = 0.5
# R6 rule 3: the more certain the date anchor, the higher. Baby stories (R7)
# are shown in the family centre, not here.
PRIORITY = ("on_this_day", "trip", "event", "person", "theme")


def timed(photos):
    """The photos that have a capture time, oldest first (ties by key, so runs repeat)."""
    return sorted((p for p in photos if p.taken_at is not None), key=lambda p: (p.taken_at, p.key))


def fixed_gap_cuts(times, gap=EVENT_GAP):
    """Indexes i where a new event starts at times[i] (times sorted): the gap to
    the previous photo is at least `gap`."""
    return [i for i in range(1, len(times)) if times[i] - times[i - 1] >= gap]


def phototoc_cuts(times, window=PHOTOTOC_WINDOW, k=PHOTOTOC_K):
    """PhotoTOC's adaptive cut (Platt et al., MSR-TR-2002-17, section 6.1): gap N
    starts an event when log(g_N) >= k + mean of log(g) over gaps N-d..N+d,
    leaving out gaps beyond either end. Zero gaps count as one second, so that
    bursts taken within the same second do not make the logarithm undefined."""
    gaps = [max((times[i] - times[i - 1]).total_seconds(), 1.0) for i in range(1, len(times))]
    logs = [math.log(g) for g in gaps]
    cuts = []
    for n, value in enumerate(logs):
        near = logs[max(0, n - window):n + window + 1]
        if value >= k + sum(near) / len(near):
            cuts.append(n + 1)
    return cuts


def split(photos, cuts):
    """Photos (sorted) split before each index in cuts."""
    bounds = [0, *cuts, len(photos)]
    return [photos[a:b] for a, b in itertools.pairwise(bounds) if b > a]


def events(photos, gap=EVENT_GAP, rule="fixed"):
    """R1: events as lists of photos, oldest first. `rule` is "fixed" or "phototoc"."""
    ordered = timed(photos)
    times = [p.taken_at for p in ordered]
    cuts = fixed_gap_cuts(times, gap) if rule == "fixed" else phototoc_cuts(times)
    return split(ordered, cuts)


def event_key(event):
    """R1's story key: the first photo's capture time to the minute."""
    return "event:" + event[0].taken_at.strftime("%Y-%m-%dT%H:%M")


def boundary_scores(found, truth, tolerance=0):
    """Precision, recall and F1 of found cut indexes against true ones; a found
    cut matches an unmatched true cut at most `tolerance` photos away."""
    unmatched = sorted(truth)
    right = 0
    for cut in sorted(found):
        near = [t for t in unmatched if abs(t - cut) <= tolerance]
        if near:
            unmatched.remove(min(near, key=lambda t: abs(t - cut)))
            right += 1
    precision = right / len(found) if found else 0.0
    recall = right / len(truth) if truth else 0.0
    f1 = 2 * precision * recall / (precision + recall) if precision + recall else 0.0
    return {"precision": precision, "recall": recall, "f1": f1, "right": right,
            "found": len(found), "truth": len(truth)}


def story_day(moment):
    """The local calendar day a moment belongs to: a day starts at 04:00 (R2)."""
    return (moment - DAY_STARTS).date()


def month_day(day):
    """(month, day) with 29 February folded into 28 February (R2)."""
    return (2, 28) if (day.month, day.day) == (2, 29) else (day.month, day.day)


def on_this_day_index(photos):
    """{(month, day): {year: photos}} of every dated photo, by story day (R2's 04:00
    day start, 29 February under 28 February), years ascending and photos in
    capture order: on_this_day reads a day from it without sorting the library again."""
    index = {}
    for photo in timed(photos):
        day = story_day(photo.taken_at)
        index.setdefault(month_day(day), {}).setdefault(day.year, []).append(photo)
    return index


def on_this_day(photos, today, index=None):
    """R2: {year: photos} for past years whose (month, day) is today's, by story day.
    `index` is on_this_day_index(photos), for a caller that asks about many days."""
    target = month_day(today if not isinstance(today, datetime) else today.date())
    if index is None:
        index = on_this_day_index(photos)
    return {year: list(members) for year, members in index.get(target, {}).items() if year < today.year}


def on_this_day_key(day, year):
    return f"on_this_day:{day.month:02d}-{day.day:02d}:{year}"


def overlap(a, b):
    """Intersection over union of two stories' picked photo keys."""
    a, b = set(a), set(b)
    return len(a & b) / len(a | b) if a | b else 0.0


def dedupe(stories, threshold=OVERLAP):
    """R6: keep, in priority order, each story that does not overlap a kept one by
    `threshold` or more. Stories are dicts with "kind", "key" and "picks" (photo
    keys). Returns (kept, dropped); the dropped ones go into cooldown with the
    story that took their place, which the caller records."""
    rank = {kind: i for i, kind in enumerate(PRIORITY)}
    kept, dropped = [], []
    for story in sorted(stories, key=lambda s: (rank.get(s["kind"], len(rank)), -s.get("score", 0.0), s["key"])):
        if any(overlap(story["picks"], other["picks"]) >= threshold for other in kept):
            dropped.append(story)
        else:
            kept.append(story)
    return kept, dropped



def shown_recently(picks, shown, today, days=365, threshold=OVERLAP):
    """R6 across days (decided 2026-11-13): a candidate that shares at least
    `threshold` of its picks (intersection over union) with any story shown in
    the last `days` days counts as already shown, whatever its key. `shown` is
    [(day, picks)]. Without it an event shown on a quiet day comes back on its
    anniversary as "on this day" with the same photos (stage 4: 29-35% of
    "on this day" stories on camroll)."""
    return any((today - day).days < days and overlap(picks, other) >= threshold for day, other in shown)

PERSON_MIN_PHOTOS = 20
RECENT_DAYS, RECENT_MIN = 90, 8
TOGETHER_MIN = 6
YEARS_MIN, PER_YEAR = 3, 3
THEMES = ("snow", "sea", "cake", "kite", "surfboard", "skateboard", "frisbee", "baseball", "tennis", "boat")
THEME_MIN = 10


def eligible_people(photos):
    """R3: {person: photos} for named, unhidden people with at least PERSON_MIN_PHOTOS
    photos. A photo with any hidden person is out of every story (D4 rule 4)."""
    by_person = {}
    for photo in timed(photos):
        if any(f.hidden for f in photo.faces):
            continue
        for person in {f.person for f in photo.faces if f.named and f.person}:
            by_person.setdefault(person, []).append(photo)
    return {p: ps for p, ps in by_person.items() if len(ps) >= PERSON_MIN_PHOTOS}


def person_stories(photos, today):
    """R3's three kinds as dicts with kind, key and photos: recent highlights,
    two people together within a calendar year, and one person across years."""
    people = eligible_people(photos)
    stories = []
    since = today - timedelta(days=RECENT_DAYS)
    for person, ps in sorted(people.items()):
        recent = [p for p in ps if since <= p.taken_at.date() <= today]
        if len(recent) >= RECENT_MIN:
            quarter = (today.month - 1) // 3 + 1
            stories.append({"kind": "person", "key": f"person_recent:{person}:{today.year}-Q{quarter}", "photos": recent})
        years = {}
        for p in ps:
            years.setdefault(p.taken_at.year, []).append(p)
        past = {y: v for y, v in years.items() if y < today.year}
        if len(past) >= YEARS_MIN:
            stories.append({"kind": "person", "key": f"person_years:{person}",
                            "photos": [p for y in sorted(past) for p in past[y]], "per_year": PER_YEAR})
    names = sorted(people)
    for i, a in enumerate(names):
        a_keys = {p.key for p in people[a]}
        for b in names[i + 1:]:
            both = [p for p in people[b] if p.key in a_keys]
            by_year = {}
            for p in both:
                by_year.setdefault(p.taken_at.year, []).append(p)
            for year, ps in sorted(by_year.items()):
                if year < today.year and len(ps) >= TOGETHER_MIN:
                    stories.append({"kind": "person", "key": f"person_together:{a}+{b}:{year}", "photos": ps})
    return stories


def theme_stories(photos, today, themes=THEMES):
    """R4: one story per theme label per past calendar year with at least THEME_MIN photos."""
    stories = []
    for theme in themes:
        by_year = {}
        for p in timed(photos):
            if theme in p.labels and p.taken_at.year < today.year:
                by_year.setdefault(p.taken_at.year, []).append(p)
        for year, ps in sorted(by_year.items()):
            if len(ps) >= THEME_MIN:
                stories.append({"kind": "theme", "key": f"theme:{theme}:{year}", "photos": ps})
    return stories


def photos_with_time(photos):
    """How many photos the time-based routes can use, for the report."""
    return sum(p.taken_at is not None for p in photos)


__all__ = [
    "Photo",
    "boundary_scores",
    "dedupe",
    "eligible_people",
    "event_key",
    "events",
    "fixed_gap_cuts",
    "on_this_day",
    "on_this_day_key",
    "overlap",
    "person_stories",
    "photos_with_time",
    "phototoc_cuts",
    "split",
    "story_day",
    "theme_stories",
    "timed",
]
