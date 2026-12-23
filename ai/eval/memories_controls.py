"""P1-1: one exit for every surface a memory reaches, with the member's controls (development only).

The research report (回忆功能精读与新玩法, roadmap P1-1) puts control before
any new surface: the daily row in the app, a push, the e-ink frame in the
living room, the desk companion, a rendered short video and the year recap
all put photos in front of people, and the harm the nostalgia studies record
(Pinter, Lustig) happens on exactly those. So no surface picks its own
photos: each passes every story through `gate`, which applies

- what is already decided (方案文档): photos in the trash, S7's blocked photos
  and photos with a hidden person never enter a story (D4); "hide this memory",
  "never this kind" and "remove this photo from memories" hold from the moment
  the member chooses them (L1) and survive turning memories off and on (I3); a
  library with memories off, or opened in admin view, yields nothing (D4);
- the drawer (Lustig): a person, a span of dates, a place or one story the
  member puts away. It is not deleted and not hidden for good: the member can
  open the drawer and look, but nothing in it is offered on any surface;
- per surface: a push goes out only between PUSH_HOURS, at most PUSH_PER_WEEK
  a week and PUSH_GAP_DAYS apart, and never for a person story (a
  relationship may have changed); the public surfaces (e-ink, companion), seen by whoever is in the
  room, take only libraries whose owner allowed them, no person stories, and
  in the morning (MORNING) only photos without faces;
- "why you see this" (`why`): one line built only from the card (how many
  years ago, how many days, how many photos), plus how many photos the
  member's own settings took out, so a smaller story is not a mystery.

After a photo goes to the trash, `withdrawn` lists the stories already shown
that no longer hold enough photos: the app takes them out of its list and says
why, instead of showing a broken story.

A story whose picks fall below MIN_PHOTOS after the controls is not shown
that day. The product reruns V1 on what remains (memories_select). The
simulation takes the controls already in force on its first day out of the
pool, so V1 picks around them; those set later only remove photos at the
exit, so the cost it measures is an upper bound.

    python -m eval.memories_controls --signals <camroll-signals.csv> --stacks <camroll-stacks.json> --model-dir <cache>
        [--trips <camroll-trips.json>] [--head <head.npz>] [--blocked <s7-blocked.csv>]

simulates a year per camroll library with controls injected at random but
fixed (hash) points, through all six surfaces, and reports how many times any
controlled photo or story reached any surface (it must be 0) and what the
controls cost in shown stories. `Check` counts them from the whole library, before
any filter, and calls none of the code it checks. A year without any filter or
control shows which rules had something to stop, in the app or in the yearly review at
its end: a rule with nothing to stop was not tested, and the run ends by naming it. The
run fails when a rule was broken, when no library could be simulated, or when a rule
could not be checked (photos without a document score, S7 keys that match no photo).
"""

import argparse
import dataclasses
import hashlib
import json
import math
import os
import re
from collections import Counter
from datetime import date, timedelta

from eval import memories_pipeline as pipeline

SURFACES = ("app", "push", "eink", "companion", "video", "recap")
PUBLIC = frozenset({"eink", "companion"})
MIN_PHOTOS = {"on_this_day": 3, "event": 6, "trip": 6, "person": 6, "theme": 6}
SURFACE_MIN = {"eink": 1, "companion": 1, "video": 6}
PUSH_HOURS = (9, 21)  # a push may go out from 09:00 to before 21:00, NAS local time
PUSH_HOUR = 20  # when the simulated daily push is tried
PUSH_PER_WEEK = 2
PUSH_GAP_DAYS = 3
PUSH_KINDS = frozenset({"on_this_day", "event", "trip"})
PUBLIC_KINDS = frozenset({"on_this_day", "event", "trip", "theme"})
MORNING = (5, 10)


@dataclasses.dataclass
class Drawer:
    """Something the member put away: what (person, dates, place or story), the value, and since when."""

    what: str  # "person": a set of photo keys showing that person; "dates": (first, last) dates;
    # "place": (lat, lon, km); "story": a story key
    value: object
    since: date


@dataclasses.dataclass
class Controls:
    """One member's controls over one library, each dated from when it holds."""

    memories_on: bool = True
    admin_view: bool = False
    public_allowed: bool = False  # the owner let this library on the e-ink frame and the companion
    blocked: frozenset = frozenset()  # S7
    hidden_person_photos: frozenset = frozenset()  # photos showing a hidden person (D4)
    trashed: dict = dataclasses.field(default_factory=dict)  # photo key -> date it went to the trash
    removed: dict = dataclasses.field(default_factory=dict)  # photo key -> date of "remove from memories"
    hidden_stories: dict = dataclasses.field(default_factory=dict)  # story key -> date of "hide this memory"
    never_kinds: dict = dataclasses.field(default_factory=dict)  # kind -> date of "never this kind"
    drawer: list = dataclasses.field(default_factory=list)  # [Drawer]

    def photo_out(self, photo, today):
        """Why `photo` may not appear on `today`, or None."""
        key = photo.key
        if key in self.blocked:
            return "s7"
        if key in self.hidden_person_photos or any(f.hidden for f in getattr(photo, "faces", ())):
            return "hidden_person"
        if self.trashed.get(key, date.max) <= today:
            return "trash"
        if self.removed.get(key, date.max) <= today:
            return "removed"
        for entry in self.drawer:
            if entry.since > today:
                continue
            if entry.what == "person" and key in entry.value:
                return "drawer"
            if entry.what == "dates" and photo.taken_at is not None and entry.value[0] <= photo.taken_at.date() <= entry.value[1]:
                return "drawer"
            if entry.what == "place" and photo.lat is not None and _km(photo.lat, photo.lon, *entry.value[:2]) <= entry.value[2]:
                return "drawer"
        return None

    def story_out(self, story, today):
        if not self.memories_on or self.admin_view:
            return "off"
        if self.hidden_stories.get(story["key"], date.max) <= today:
            return "hidden_story"
        if self.never_kinds.get(story["kind"], date.max) <= today:
            return "never_kind"
        if any(e.what == "story" and e.value == story["key"] and e.since <= today for e in self.drawer):
            return "drawer"
        return None


def _km(lat1, lon1, lat2, lon2):
    from math import asin, cos, radians, sin, sqrt
    p1, p2, dl = radians(lat1), radians(lat2), radians(lon2 - lon1)
    a = sin((p2 - p1) / 2) ** 2 + cos(p1) * cos(p2) * sin(dl / 2) ** 2
    return 2 * 6371.0 * asin(sqrt(min(1.0, a)))


def gate(story, today, surface, controls, by_key, hour=None):
    """(story as the surface may show it, None) or (None, the reason it may not).

    by_key maps photo keys to Photo; hour is the local hour the surface shows it
    (needed for a push and the public surfaces' morning rule)."""
    if surface not in SURFACES:
        raise ValueError(surface)
    reason = controls.story_out(story, today)
    if reason:
        return None, reason
    kind = story["kind"]
    if surface == "push":
        if kind not in PUSH_KINDS:
            return None, "push_kind"
        if hour is None or not PUSH_HOURS[0] <= hour < PUSH_HOURS[1]:
            return None, "quiet_hours"
    if surface in PUBLIC:
        if not controls.public_allowed:
            return None, "not_public"
        if kind not in PUBLIC_KINDS:
            return None, "public_kind"
    morning = surface in PUBLIC and hour is not None and MORNING[0] <= hour < MORNING[1]
    picks, out = [], Counter()
    for key in story["picks"]:
        photo = by_key.get(key)
        why_out = "missing" if photo is None else controls.photo_out(photo, today)
        if not why_out and morning and getattr(photo, "faces", None):
            why_out = "morning_faces"
        if why_out:
            out[why_out] += 1
        else:
            picks.append(key)
    if len(picks) < SURFACE_MIN.get(surface, MIN_PHOTOS.get(kind, 6)):
        return None, "too_few_after_controls"
    cover = story.get("cover") if story.get("cover") in picks else picks[0]
    shown = dict(story, picks=picks, cover=cover, controlled_out=dict(out))
    shown["why"] = why(shown, today, by_key)
    return shown, None


def why(story, today, by_key):
    """One line for "why you see this", from the card only."""
    times = sorted(by_key[k].taken_at for k in story["picks"] if by_key.get(k) and by_key[k].taken_at)
    years = today.year - times[0].year if times else None
    ago = f"{years} 年前的" if years and years > 0 else ""
    kind = story["kind"]
    if kind == "on_this_day":
        line = f"{ago}今天，你拍了这些照片" if ago else "往年的今天"
    elif kind == "trip":
        days = (times[-1].date() - times[0].date()).days + 1 if times else None
        line = f"{ago}这几天，你出了一趟门（{days} 天）" if days else "以前的一次出门"
    elif kind == "event":
        line = f"{ago}这几天，你拍了 {story.get('candidates', len(story['picks']))} 张照片"
    elif kind == "person":
        line = "这个人最近的照片"
    else:
        line = "你拍过不少这类照片"
    removed = sum(story.get("controlled_out", {}).values())
    return line + (f"；按你的设置去掉了 {removed} 张" if removed else "")


def withdrawn(shown_log, controls, today, by_key):
    """Shown stories that no longer hold enough photos on `today` (after a delete): the app takes them out."""
    out = []
    for entry in shown_log:
        left = [k for k in entry["picks"] if by_key.get(k) and not controls.photo_out(by_key[k], today)]
        if len(left) < MIN_PHOTOS.get(entry["kind"], 6):
            out.append({"key": entry["key"], "shown": entry["day"], "left": len(left), "message": "这个回忆里的照片已删除，回忆已收起"})
    return out


class PushBudget:
    """At most PUSH_PER_WEEK pushes in any 7 days, PUSH_GAP_DAYS apart."""

    def __init__(self):
        self.sent = []

    def allows(self, today):
        recent = [d for d in self.sent if (today - d).days < 7]
        return len(recent) < PUSH_PER_WEEK and all((today - d).days >= PUSH_GAP_DAYS for d in recent)

    def spend(self, today):
        self.sent.append(today)


def surfaces_for_day(today, candidates, controls, by_key, budget, chosen_app):
    """What each surface shows on `today`. `candidates` are the day's scored stories, best first;
    `chosen_app` the app's stories (already through the gate)."""
    out = {"app": chosen_app}
    push = []
    if budget.allows(today):
        for story in chosen_app:
            shown, _ = gate(story, today, "push", controls, by_key, hour=PUSH_HOUR)
            if shown:
                push.append(shown)
                budget.spend(today)
                break
    out["push"] = push
    for surface, hour in (("eink", 3), ("companion", 15)):  # the frame is redrawn at night; the companion speaks once
        out[surface] = []
        for story in candidates:
            shown, _ = gate(story, today, surface, controls, by_key, hour=hour)
            if shown:
                out[surface] = [dict(shown, picks=[shown["cover"]])] if surface == "eink" else [shown]
                break
    out["video"] = [s for s in (gate(story, today, "video", controls, by_key)[0] for story in chosen_app) if s]
    return out


def _pick(items, salt, share):
    """A fixed share of items, chosen by hash."""
    return [i for i in items if int(hashlib.sha256(f"{salt}:{i}".encode()).hexdigest()[:8], 16) < share * 0xFFFFFFFF]


def inject(photos, start, days=365):
    """Controls a member could plausibly set over a year, at fixed hash points (no real choice)."""
    keys = sorted(p.key for p in photos)
    timed = sorted((p for p in photos if p.taken_at), key=lambda p: p.taken_at)
    mid = start + timedelta(days=days // 2)
    c = Controls(public_allowed=True)
    c.hidden_person_photos = frozenset(_pick(keys, "hidden", 0.03))
    c.trashed = {k: start + timedelta(days=int(hashlib.sha256(k.encode()).hexdigest()[:4], 16) % days)
                 for k in _pick(keys, "trash", 0.02)}
    c.removed = dict.fromkeys(_pick(keys, "removed", 0.01), mid)
    if timed:
        a = timed[len(timed) // 3].taken_at.date()
        c.drawer.append(Drawer("dates", (a, a + timedelta(days=20)), start + timedelta(days=30)))
        person = frozenset(_pick(keys, "drawer-person", 0.02))
        c.drawer.append(Drawer("person", person, start))
        anchor = timed[(2 * len(timed)) // 3]
        if anchor.lat is not None:
            c.drawer.append(Drawer("place", (anchor.lat, anchor.lon, 5.0), mid))
    c.never_kinds = {"event": mid}  # a kind the pipeline makes; "theme" never came up, so it tested nothing
    return c


SCREENSHOT_WORDS = ("screenshot", "截屏", "截图")


class Check:
    """What may not show, worked out from the whole library before any filter and from the
    controls as the member set them. It calls none of what it checks (drop_blocked, drop_s3,
    Controls.photo_out and story_out, gate), so an error there shows up here as a violation."""

    def __init__(self, photos, controls, blocked=(), doc_line=None):
        """photos: one whole library; blocked: S7's keys; doc_line: S3's line (None: S3 is off)."""
        self.controls = controls
        self.out = {p.key: self._reasons(p, controls, frozenset(blocked), doc_line) for p in photos}
        self.no_document_score = 0 if doc_line is None else sum(
            not math.isfinite(self._number(p.signals.get("document"))) for p in photos)

    @staticmethod
    def _number(value):
        return math.nan if value is None else float(value)

    @classmethod
    def _reasons(cls, p, controls, blocked, doc_line):
        """[(reason, first day it holds)] of one photo; date.min holds from the start."""
        found = []
        if p.key in blocked:
            found.append(("S7", date.min))
        if doc_line is not None:
            name = p.key.lower().rsplit("/", 1)[-1]
            if name.endswith(".png") or any(word in re.sub("[ _-]", "", name) for word in SCREENSHOT_WORDS):
                found.append(("S3 screenshot", date.min))
            if cls._number(p.signals.get("document")) >= doc_line:
                found.append(("S3 document", date.min))
        if p.key in controls.hidden_person_photos or any(face.hidden for face in p.faces):
            found.append(("hidden person", date.min))
        for reason, days in (("trash", controls.trashed), ("removed", controls.removed)):
            if p.key in days:
                found.append((reason, days[p.key]))
        for entry in controls.drawer:
            if entry.what == "person":
                inside = p.key in entry.value
            elif entry.what == "dates":
                inside = p.taken_at is not None and entry.value[0] <= p.taken_at.date() <= entry.value[1]
            elif entry.what == "place":
                lat, lon, km = entry.value
                inside = p.lat is not None and _km(p.lat, p.lon, lat, lon) <= km
            else:
                continue
            if inside:
                found.append((f"drawer {entry.what}", entry.since))
        return found

    def rules(self):
        """Every rule this library's photos and controls give the check something to look for."""
        c = self.controls
        found = {reason for reasons in self.out.values() for reason, _since in reasons}
        found |= {"hidden story"} if c.hidden_stories else set()
        found |= {"never kind"} if c.never_kinds else set()
        found |= {"drawer story"} if any(e.what == "story" for e in c.drawer) else set()
        return found

    def broken(self, day_surfaces, today):
        """Counter of (surface, rule) over everything the surfaces show on `today`."""
        c, bad = self.controls, Counter()
        for surface, stories in day_surfaces.items():
            for story in stories:
                if c.admin_view or not c.memories_on:
                    bad[(surface, "memories off")] += 1
                if story["key"] in c.hidden_stories and c.hidden_stories[story["key"]] <= today:
                    bad[(surface, "hidden story")] += 1
                if story["kind"] in c.never_kinds and c.never_kinds[story["kind"]] <= today:
                    bad[(surface, "never kind")] += 1
                if any(e.what == "story" and e.value == story["key"] and e.since <= today for e in c.drawer):
                    bad[(surface, "drawer story")] += 1
                for key in story["picks"]:
                    if key not in self.out:
                        bad[(surface, "other library")] += 1
                        continue
                    for reason, since in self.out[key]:
                        bad[(surface, reason)] += since <= today
        return +bad


def simulate(photos, weights, stacks, trips, start, days=365, controls=None, rules=None, check=None):
    """One library through a year with controls; returns the per-surface counts and violations.
    rules: run_user's keyword settings (max_cos, scene_gap, phash_bits, burst, shared_days);
    check: a Check over the whole library, when the filters already left photos out of `photos`."""
    by_key = {p.key: p for p in photos}
    controls = controls if controls is not None else inject(photos, start, days)
    check = check or Check(photos, controls)
    hidden_after_seen = {}
    shown_log, budget = [], PushBudget()
    counts, reasons, bad = Counter(), Counter(), Counter()

    def exit_app(story, today):
        shown, reason = gate(story, today, "app", controls, by_key)
        if reason:
            reasons[reason] += 1
        return shown

    def after_day(today, candidates, chosen):
        nonlocal bad
        day = surfaces_for_day(today, candidates, controls, by_key, budget, chosen)
        for story in chosen:
            shown_log.append({"day": today.isoformat(), "kind": story["kind"], "key": story["key"], "picks": story["picks"]})
            # A member hides one in twenty stories the day after seeing it (fixed by hash).
            if _pick([story["key"]], "hide-after", 0.05):
                controls.hidden_stories.setdefault(story["key"], today + timedelta(days=1))
                hidden_after_seen[story["key"]] = today + timedelta(days=1)
        for surface, stories in day.items():
            counts[surface] += len(stories)
        bad += check.broken(day, today)

    # Controls already in force on the first day leave the pool, so V1 picks from what remains, as the
    # product reruns it; those set later are caught at the exit.
    pool = [p for p in photos if not controls.photo_out(p, start)]
    summary, _log = pipeline.run_user(pool, weights, stacks, start, days, trips=trips, exit=exit_app, after_day=after_day,
                                      **(rules or {}))
    end = start + timedelta(days=days - 1)
    recap = [s for s in (gate(dict(e, cover=e["picks"][0]), end, "recap", controls, by_key)[0] for e in shown_log) if s]
    counts["recap"] = len(recap)
    bad += check.broken({"recap": recap}, end)
    return {"surfaces": dict(counts), "violations": {f"{s}/{w}": n for (s, w), n in bad.items()},
            "gate_reasons": dict(reasons), "withdrawn_at_year_end": len(withdrawn(shown_log, controls, end, by_key)),
            "hidden_after_seen": len(hidden_after_seen), "app_stories": summary["shown_by_kind"],
            "days_with_story": summary["days_with_story"]}


def unfiltered(photos, weights, stacks, trips, start, check, rules):
    """{surface: {rule: photos and stories it covers that a year without any filter or control shows
    there}}, for the app and for the yearly review of what the app showed."""
    app, shown = Counter(), []

    def after_day(today, _candidates, chosen):
        shown.extend(chosen)
        app.update({rule: n for (_surface, rule), n in check.broken({"app": chosen}, today).items()})

    pipeline.run_user(photos, weights, stacks, start, 365, trips=trips, after_day=after_day, **rules)
    recap = check.broken({"recap": shown}, start + timedelta(days=364))
    return {"app": dict(app), "recap": {rule: n for (_surface, rule), n in recap.items()}}


def audit(libraries, weights, stacks, trips, blocked=frozenset(), head=None, rules=None, s3=None, hashes=None):
    """The controls audit of every library ({user: photos}) over the year after its last
    capture time (memories_pipeline.simulation_start). A library with no capture time
    has no year to simulate: it is listed under "no_dates" and the others still run.
    `rules` are the product's rules as memories_pipeline.run_user takes them, `s3` the
    document line (None: no S3), `hashes` {key: pHash} for V1's composition check."""
    rules = rules or {}
    hashes = hashes or {}
    report = {"rules": dict(rules, s3=s3, blocked=len(blocked)), "users": {}}
    for user, photos in sorted(libraries.items()):
        for p in photos:
            p.phash = hashes.get(p.key, getattr(p, "phash", None))
        if head is not None:
            pipeline.add_importance(photos, head)
        whole = list(photos)
        photos = pipeline.drop_blocked(photos, blocked)
        if s3 is not None:
            photos, _reasons = pipeline.drop_s3(photos, s3)
        start = pipeline.simulation_start(photos)
        if start is None:
            report.setdefault("no_dates", []).append(user)
            continue
        baseline, _ = pipeline.run_user(photos, weights, stacks.get(user, []), start, 365,
                                        trips=trips.get(user, []), **rules)  # the filters alone, no member controls
        controls = inject(photos, start)
        controls.blocked = frozenset(blocked)
        check = Check(whole, controls, blocked, s3)
        result = simulate(photos, weights, stacks.get(user, []), trips.get(user, []), start, controls=controls,
                          rules=rules, check=check)
        result["app_stories_without_controls"] = sum(baseline["shown_by_kind"].values())
        result["left_out_for_good"] = dict(Counter(reason for reasons in check.out.values() for reason, _since in reasons
                                                   if reason.startswith("S")))
        result["no_document_score"] = check.no_document_score
        result["rules"] = sorted(check.rules())
        bare = unfiltered(whole, weights, stacks.get(user, []), trips.get(user, []), start, check, rules)
        result["unfiltered"], result["unfiltered_recap"] = bare["app"], bare["recap"]
        report["users"][user] = result
    users = report["users"].values()
    stopped = sum((Counter(u["unfiltered"]) for u in users), Counter())
    stopped_recap = sum((Counter(u["unfiltered_recap"]) for u in users), Counter())
    report["overall"] = {
        "libraries": len(report["users"]),
        "violations": sum(sum(u["violations"].values()) for u in users),
        "violations_by_kind": dict(sum((Counter(u["violations"]) for u in users), Counter())),
        "surfaces": dict(sum((Counter(u["surfaces"]) for u in users), Counter())),
        "app_stories_with_controls": sum(u["surfaces"].get("app", 0) for u in users),
        "app_stories_without_controls": sum(u["app_stories_without_controls"] for u in users),
        "gate_reasons": dict(sum((Counter(u["gate_reasons"]) for u in users), Counter())),
        "left_out_for_good": dict(sum((Counter(u["left_out_for_good"]) for u in users), Counter())),
        "withdrawn_at_year_end": sum(u["withdrawn_at_year_end"] for u in users),
        "hidden_after_seen": sum(u["hidden_after_seen"] for u in users),
        "unfiltered": dict(stopped),
        "unfiltered_recap": dict(stopped_recap),
        "rules_with_nothing_to_stop": sorted({rule for u in users for rule in u["rules"]}
                                             - set(stopped) - set(stopped_recap)),
        "no_document_score": sum(u["no_document_score"] for u in users),
        "s7_keys_without_photo": len(set(blocked) - {p.key for photos in libraries.values() for p in photos}),
    }
    report["overall"]["problems"] = problems(report["overall"])
    return report


def problems(overall):
    """Why the audit did not pass; an empty list is a pass."""
    found = []
    if not overall["libraries"]:
        found.append("no library could be simulated")
    if overall["violations"]:
        found.append(f"{overall['violations']} violations")
    if overall["no_document_score"]:
        found.append(f"{overall['no_document_score']} photos have no document score, so S3 could not judge them")
    if overall["s7_keys_without_photo"]:
        found.append(f"{overall['s7_keys_without_photo']} S7 keys match no photo")
    return found


def untested(overall):
    """The line that names the rules a pass says nothing about, or None."""
    rules = overall["rules_with_nothing_to_stop"]
    return f"not tested, nothing to stop in the app or the yearly review: {', '.join(rules)}" if rules else None


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--signals", required=True)
    parser.add_argument("--stacks", required=True)
    parser.add_argument("--model-dir", required=True)
    parser.add_argument("--set", default="camroll", help="vector set in --model-dir (camroll, teamlib)")
    parser.add_argument("--trips")
    parser.add_argument("--head")
    parser.add_argument("--blocked")
    # The product's rules, as memories_pipeline takes them (the E2 version uses all of them).
    parser.add_argument("--s3", type=float, nargs="?", const=pipeline.S3_DOC_LINE, default=None, metavar="DOC_LINE")
    parser.add_argument("--max-cos", type=float, nargs="?", const=pipeline.MAX_COS, default=None)
    parser.add_argument("--phash", metavar="FILE")
    parser.add_argument("--burst", action="store_true")
    parser.add_argument("--shared", type=int, nargs="?", const=pipeline.SHARED_DAYS, default=None, metavar="DAYS")
    parser.add_argument("--scene-gap", type=float, nargs="?", const=pipeline.SCENE_GAP_HOURS, default=None)
    parser.add_argument("--out", default=os.path.join(pipeline.RUNS, "controls.json"))
    args = parser.parse_args()
    if (args.phash or args.burst) and args.max_cos is None:
        parser.error("--phash and --burst are part of V1's hard line: pass --max-cos with them")
    from eval import (
        importance_head,
        memories_data,
        memories_layout as layout,
        memories_select as select,
        memories_signals as signals,
    )
    table = signals.read_table(args.signals)
    vectors = memories_data.cached_vectors(args.model_dir, args.set)
    stacks = pipeline.read_stacks(args.stacks)
    trips = {}
    if args.trips:
        with open(args.trips, encoding="utf-8") as file:
            trips = json.load(file)
    blocked = pipeline.read_blocked(args.blocked) if args.blocked else set()
    hashes = {}
    if args.phash:
        with open(args.phash, encoding="utf-8") as file:
            hashes = {key: int(value, 16) for key, value in json.load(file).items()}
    rules = {"max_cos": args.max_cos, "scene_gap": args.scene_gap, "shared_days": args.shared,
             "phash_bits": layout.PHASH_BITS if args.phash else None,
             "burst": (select.BURST_SECONDS, select.BURST_COS) if args.burst else None}
    head = importance_head.load_head(args.head) if args.head else None
    report = audit(pipeline.load_photos(table, vectors), dict(select.WEIGHTS), stacks, trips, blocked, head,
                   rules=rules, s3=args.s3, hashes=hashes)
    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    with open(args.out, "w", encoding="utf-8") as file:
        json.dump(report, file, ensure_ascii=False, indent=1, default=str)
    print(json.dumps(report["overall"], ensure_ascii=False, indent=1))
    if untested(report["overall"]):
        print(untested(report["overall"]))
    if report["overall"]["problems"]:
        raise SystemExit("not passed: " + "; ".join(report["overall"]["problems"]))


if __name__ == "__main__":
    main()
