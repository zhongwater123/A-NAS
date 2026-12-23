"""Stage 5: captions (G2), storylines and titles (G3), checks (G4) on stage 4's stories.

Takes the stories stage 4 showed (memories_pipeline's JSON: day, kind, key,
user, picks, cover), samples PER_KIND of each kind by a hash of the key, and
for each one builds the card of facts G3 may use from camroll's signals table
(capture times, cities) and R5's trips (destinations, days). Then it asks the
delivered Qwen3.5-4B through llama-server twice, so G2's card can be judged:

- structured: every key photo described only by date, time of day and city
  (memories_titles.structured_description);
- captioned: the same plus G2's one-sentence caption of the 512 px thumbnail.

Each answer goes through G4; a rejected one is sent back once with the
problems, a second failure falls back to G1's template. The output records
both versions, the template, every rejection and the time each call took,
and a summary: how often G4 passed at once, after the retry, or fell back.
Captions are cached by photo key, so a stopped run resumes; a key photo that
gets no caption sends the captioned version to the template (and --resume asks
again). Each row carries input_id, a hash of what it was written from; --resume
keeps a row only while that is unchanged.

    python -m eval.memories_generate --stories pipeline.json --url http://127.0.0.1:8090 \\
        [--per-kind 20] [--key-photos 3] [--out runs/memories/stage5.json]
"""

import argparse
import collections
import hashlib
import io
import json
import os
import re
import time
from datetime import date, datetime

from PIL import Image, ImageOps

from eval import datasets, memories_data, memories_signals, memories_titles, memories_trips

PER_KIND = 20
KEY_PHOTOS = 3
CAPTION_EDGE = 512
PLAN_TOKENS = 700
VARIANTS = ("structured", "captioned")


def sample(stories, per_kind=PER_KIND, exclude=frozenset()):
    """per_kind stories of each kind, picked by a hash of user and key. Stories
    in exclude (user|key, judged in an earlier round) are left out; a kind with
    too few is taken whole and the other kinds fill up, in turn, to per_kind
    times the number of kinds."""
    by_kind = collections.defaultdict(list)
    for story in stories:
        if f"{story['user']}|{story['key']}" not in exclude:
            by_kind[story["kind"]].append(story)
    ranked = {kind: sorted(group, key=lambda s: hashlib.sha256(f"{s['user']}|{s['key']}".encode()).hexdigest())
              for kind, group in by_kind.items()}
    chosen = {kind: ranked[kind][:per_kind] for kind in sorted(ranked)}
    kinds = {story["kind"] for story in stories}  # a kind left with nothing still counts
    missing = per_kind * len(kinds) - sum(len(group) for group in chosen.values())
    while missing > 0:
        spare = [kind for kind in sorted(ranked) if len(chosen[kind]) < len(ranked[kind])]
        if not spare:
            break
        for kind in spare[:missing]:
            chosen[kind].append(ranked[kind][len(chosen[kind])])
            missing -= 1
    return [story for kind in sorted(chosen) for story in chosen[kind]]


def judged_keys(paths):
    """user|key of every story in earlier results files."""
    keys = set()
    for path in paths:
        with open(path, encoding="utf-8") as file:
            keys |= {f"{s['user']}|{s['key']}" for s in json.load(file)["stories"]}
    return frozenset(keys)


def parse_time(text):
    return datetime.fromisoformat(text) if text else None


def key_order(story, count=KEY_PHOTOS):
    """The cover first, then the other picks in pick order, up to count."""
    picks = story["picks"]
    cover = story.get("cover")
    ordered = ([cover] if cover in picks else []) + [key for key in picks if key != cover]
    return ordered[:count]


class Context:
    """What the cards draw on: the signals table, the trips and the home cities."""

    def __init__(self, table, trips, homes):
        self.table = table  # {key: row}
        self.trips = trips  # {(user, trip key): trip}
        self.homes = homes  # {user: {month index: frozenset of city names}}
        self.place_names = {name for row in table.values() for name in (row.get("place_name"), row.get("place_display"))
                            if name}

    @classmethod
    def load(cls, signals_path, trips_path):
        table = memories_signals.read_table(signals_path)
        with open(trips_path, encoding="utf-8") as file:
            trips = {(user, trip["key"]): trip for user, found in json.load(file).items() for trip in found}
        return cls(table, trips, home_names(table))

    def taken(self, key):
        return parse_time(self.table.get(key, {}).get("taken_at"))

    def city(self, key):
        """The place a card names: place_display (a name a reader knows, PhotoBench and
        the next round) when the table has it, else S5's place_name (judged camroll runs)."""
        row = self.table.get(key, {})
        return row.get("place_display") or row.get("place_name")

    def latitude(self, key):
        return self.table.get(key, {}).get("lat")

    def longitude(self, key):
        return self.table.get(key, {}).get("lon")

    def utc_offset(self, key):
        """Minutes, for a phone photo of the team library; None elsewhere (older tables lack it)."""
        value = self.table.get(key, {}).get("utc_offset")
        return int(value) if value is not None else None


def home_names(table):
    """{user: {month index: home city names}} by R5's vote of days, on the
    table's place IDs, which are rolled up to cities as trips use them."""
    days = collections.defaultdict(lambda: collections.defaultdict(set))
    names = {}
    for row in table.values():
        if row.get("place") is None or not row.get("taken_at"):
            continue
        place = int(row["place"])
        days[row["library"]][place].add(parse_time(row["taken_at"]).date())
        names[place] = row.get("place_display") or row.get("place_name")
    return {user: {month: frozenset(names[p] for p in found if names.get(p))
                   for month, found in memories_trips.home_cities(by_place).items()}
            for user, by_place in days.items()}


CJK = re.compile("[一-鿿]")


def trip_countries(trip, context):
    """The trip's countries in Chinese, most days first: without them the model
    guessed (a trip through Namibia and South Africa became 南非三城).

    R5 writes them as the trip's "countries", most days first (eval-a 9e0c4ff6): its
    days are distinct dates, and its places carry R5's correction for a nearest place
    barely across a border, which each photo's own nearest place does not (12 shore
    photos matched to a village across a strait). Adding up the destinations' days
    instead counts a day twice when a city and one of its districts share it.
    Trips files written before that field fall back to the photos' own countries."""
    if trip.get("countries"):
        names = (memories_titles.COUNTRY_NAMES.get(c.get("country") or "") for c in trip["countries"])
        return list(dict.fromkeys(name for name in names if name))
    days = collections.defaultdict(set)
    for key in trip.get("photos", []):
        row = context.table.get(key, {})
        name = memories_titles.COUNTRY_NAMES.get(row.get("country") or "")
        when = parse_time(row.get("taken_at"))
        if name and when:
            days[name].add(when.date())
    return sorted(days, key=lambda name: (-len(days[name]), name))


def facts_for(story, context):
    picks = story["picks"]
    times = [t for t in (context.taken(key) for key in picks) if t is not None]
    start, end = min(times), max(times)
    destinations, destination_days, days, countries, visit, previous = [], [], None, [], None, None
    main_level = None
    if story["kind"] == "trip":
        trip = context.trips.get((story["user"], story["key"]))
        if trip:
            start, end = parse_time(trip["start"]), parse_time(trip["end"])
            # Only places with a Chinese name: the model transliterates the others
            # its own way (Bar Harbor became 巴伯港 and 巴尔哈伯 in stage 5). When the main
            # destination has none, list none: a lesser place would stand in for it
            # (7 days in Harrison read as 波士顿、南温德姆; 13 of camroll's 49 trips).
            if main_destination(trip):
                main_level = trip["destinations"][0].get("level")
                chosen = [d for d in trip["destinations"] if d.get("name") and CJK.search(d["name"])][:3]
                destinations = [d["name"] for d in chosen]
                if all(isinstance(d.get("days"), int) for d in chosen):
                    destination_days = [d["days"] for d in chosen]
            days = trip["days"]
            countries = trip_countries(trip, context)
            visit, previous = trip_visit(story["user"], trip, context)
    cities = collections.Counter(c for c in (context.city(key) for key in picks) if c)
    homes = context.homes.get(story["user"], {}).get(memories_trips.month_index(start.date()), frozenset())
    return memories_titles.StoryFacts(
        kind=story["kind"], key=story["key"], today=date.fromisoformat(story["day"]), start=start, end=end,
        photos=len(picks), cities=sorted(cities.items()), located=sum(cities.values()), home_cities=homes,
        destinations=destinations, destination_days=destination_days, days=days, countries=countries,
        main_level=main_level,
        visit=visit if visit and visit >= 2 else None, previous_visit=previous if visit and visit >= 2 else None)


def main_destination(trip):
    destinations = trip.get("destinations") or []
    name = destinations[0].get("name") if destinations else None
    return name if name and CJK.search(name) else None


def trip_visit(user, trip, context):
    """(n, start of the trip before) where this is the library's nth trip whose main
    destination is this one's (R5). Names are compared, so the
    trips must name prefecture-level cities (S5's roll-up: a city's districts take its name)."""
    main = main_destination(trip)
    if main is None:
        return None, None
    start = parse_time(trip["start"])
    before = sorted(parse_time(other["start"]) for (owner, _key), other in context.trips.items()
                    if owner == user and main_destination(other) == main and parse_time(other["start"]) < start)
    return len(before) + 1, (before[-1] if before else None)


def photo_bytes(key, base=None):
    """The photo's file: camroll from its user's archive, PhotoBench from the
    extracted original (photobench/raw/<album>/<file>, as memories_signals reads it),
    the team library from teamlib/P<n>/<relpath> (memories_teamlib_fetch's copy)."""
    prefix = memories_signals.PHOTOBENCH + ":"
    if key.startswith(prefix):
        album, name = key.removeprefix(prefix).split("/", 1)
        with open(os.path.join(base or datasets.ROOT, memories_signals.PHOTOBENCH, "raw", album, name), "rb") as file:
            return file.read()
    team = memories_signals.TEAMLIB + ":"
    if key.startswith(team):
        person, relpath = key.removeprefix(team).split("/", 1)
        with open(os.path.join(base or datasets.ROOT, memories_signals.TEAMLIB, person, *relpath.split("/")), "rb") as file:
            return file.read()
    user, photo_id = memories_data.split_key(key)
    with memories_data.Archive(user, base) as archive:
        return archive.read(photo_id)


def thumbnail(key, edge=CAPTION_EDGE):
    with Image.open(io.BytesIO(photo_bytes(key))) as opened:
        image = ImageOps.exif_transpose(opened).convert("RGB")
    image.thumbnail((edge, edge), Image.Resampling.LANCZOS)
    out = io.BytesIO()
    image.save(out, format="JPEG", quality=90)
    return out.getvalue()


class Captions:
    """G2 captions cached by photo key in a JSON file."""

    def __init__(self, path, client):
        self.path, self.client = path, client
        self.cache = {}
        if os.path.exists(path):
            with open(path, encoding="utf-8") as file:
                self.cache = json.load(file)

    def get(self, key):
        # A failure is not kept, whether the model could not be reached or gave back nothing:
        # the next run asks again.
        if not (self.cache.get(key) or {}).get("caption"):
            started = time.monotonic()
            try:
                text = self.client.caption(thumbnail(key))
            except (OSError, ValueError) as error:
                text = None
                print(f"  caption failed {key}: {error}", flush=True)
            self.cache[key] = {"caption": text, "seconds": round(time.monotonic() - started, 1)}
            self.save()
        entry = self.cache[key]
        # A description that guesses thoughts or purposes is asked for again, once, with
        # the visible-only prompt; the first one is kept beside it ("first").
        if entry.get("caption") and "first" not in entry and memories_titles.guessed_words(entry["caption"]):
            started = time.monotonic()
            try:
                second = memories_titles.visible_caption(
                    self.client.caption(thumbnail(key), memories_titles.CAPTION_PROMPT_VISIBLE))
            except (OSError, ValueError) as error:
                print(f"  caption failed {key}: {error}", flush=True)
            else:
                if second:
                    self.cache[key] = {**entry, "caption": second, "first": entry["caption"],
                                       "seconds_visible": round(time.monotonic() - started, 1)}
                    self.save()
        return self.cache[key]["caption"]

    def save(self):
        with open(self.path, "w", encoding="utf-8") as file:
            json.dump(self.cache, file, ensure_ascii=False, indent=1)


def key_photos(story, context, captions=None):
    photos = []
    for number, key in enumerate(key_order(story), start=1):
        when = context.taken(key)
        text = memories_titles.structured_description(when, context.city(key), [], [])
        if captions is not None:
            caption = captions.get(key)
            if caption:
                text = f"{text}；{caption}" if text else caption
        photos.append(memories_titles.KeyPhoto(ref=f"p{number}", key=key, taken_at=when, score=None, caption=text,
                                               latitude=context.latitude(key), longitude=context.longitude(key),
                                               utc_offset=context.utc_offset(key)))
    return photos


def input_id(story, context, variants=VARIANTS, check=False):
    """A short hash of what a story's row is generated from: the story, its picks and
    cover, the key photos in order, the versions asked for, G5 or not, and the card
    the model reads (facts and each key photo's date and place; captions are cached
    by photo key). A resumed run keeps a row only while this is unchanged: stage 4
    can pick other photos under the same story key, and the old titles would then
    sit on the new photos. Written into each row for later steps to check."""
    facts = facts_for(story, context)
    photos = key_photos(story, context)
    data = {"user": story["user"], "key": story["key"], "kind": story["kind"], "day": story["day"],
            "picks": story["picks"], "cover": story.get("cover"), "key_photos": key_order(story),
            # G4 works out the sun and the season from these; the card does not show them.
            "sky": [(p.taken_at.isoformat() if p.taken_at else None, p.latitude, p.longitude, p.utc_offset) for p in photos],
            "variants": list(variants), "look": bool(check),
            "card": memories_titles.card(facts, photos, memories_titles.template_title(facts))}
    return hashlib.sha256(json.dumps(data, ensure_ascii=False, sort_keys=True).encode()).hexdigest()[:16]


def caption_fallback(facts, photos, failed):
    """The captioned version when a key photo has no description (the model could not
    read it): G1's template, as for any answer G4 cannot pass, marked so that the
    summary counts it and a resumed run asks again."""
    title, subtitle = memories_titles.template_title(facts)
    return {"title": title, "subtitle": subtitle, "segments": memories_titles.template_segments(photos),
            "source": "template", "repaired": [], "rejected": [[f"图片描述失败：{'、'.join(failed)}"]],
            "answers": [], "caption_failed": failed}


def generate(stories, context, client, captions, variants=VARIANTS, on_story=None, check=False):
    """on_story(results so far) after each story, so a long run can be saved as it goes.
    check: look at each key photo again with the written text (G5)."""
    def ask(prompt, schema):
        return client.chat(prompt, PLAN_TOKENS, schema)

    def look(photo, prompt, schema):
        return client.look(thumbnail(photo.key), prompt, schema)

    results = []
    for number, story in enumerate(stories, start=1):
        facts = facts_for(story, context)
        title, subtitle = memories_titles.template_title(facts)
        row = {"key": story["key"], "kind": story["kind"], "user": story["user"], "day": story["day"],
               "key_photos": key_order(story), "input_id": input_id(story, context, variants, check),
               "template_title": title, "template_subtitle": subtitle}
        for variant in variants:
            photos = key_photos(story, context, captions if variant == "captioned" else None)
            started = time.monotonic()
            failed = [p.ref for p in photos if not (captions.cache.get(p.key) or {}).get("caption")] \
                if variant == "captioned" else []
            if failed:
                written = caption_fallback(facts, photos, failed)
            else:
                written = memories_titles.write_story(facts, photos, ask, place_names=context.place_names,
                                                      look=look if check and variant == "captioned" else None)
            written["seconds"] = round(time.monotonic() - started, 1)
            written["card"] = memories_titles.card(facts, photos, (title, subtitle))
            row[variant] = written
        results.append(row)
        print(f"{number}/{len(stories)} {story['kind']} {story['key']}: "
              + " | ".join(f"{row[v]['title']} ({row[v]['source']})" for v in reversed(variants)), flush=True)
        if on_story:
            on_story(results)
    return results


def problem_kind(problem):
    """“七城”和卡片对不上：… → 和卡片对不上; the quoted words differ from story to story."""
    return re.sub(r"“[^”]*”", "", problem).split("：")[0]


def summary(results, captions, variants=VARIANTS):
    out = {"stories": len(results), "by_kind": dict(collections.Counter(r["kind"] for r in results))}
    for variant in variants:
        written = [r[variant] for r in results]
        problems = collections.Counter(problem_kind(p) for w in written for attempt in w["rejected"] for p in attempt)
        out[variant] = {
            "first_pass": sum(w["source"] == "model" and not w["rejected"] for w in written),
            "repaired": sum(bool(w.get("repaired")) for w in written),
            "after_retry": sum(w["source"] == "model" and bool(w["rejected"]) for w in written),
            "template": sum(w["source"] == "template" for w in written),
            "caption_failed": sum(bool(w.get("caption_failed")) for w in written),  # of template: no model call
            "look_failed": sum(bool(w.get("look_failed")) for w in written),  # G5 had no answer: written, not checked
            "seconds_median": sorted(w["seconds"] for w in written)[len(written) // 2] if written else None,
            "problems": dict(problems.most_common(12)),
        }
    seconds = sorted(c["seconds"] for c in captions.cache.values() if c.get("caption"))
    out["captions"] = {"count": len(seconds), "failed": sum(not c.get("caption") for c in captions.cache.values()),
                       "seconds_median": seconds[len(seconds) // 2] if seconds else None}
    return out


def pair_sheet(results, out, first, second):
    """A blind A/B sheet of two versions of each story's title, both from the
    model, in an order fixed by a hash of the key; which is A goes to the sheet's
    key file (memories_titles.key_path), not to the judges."""
    rows = []
    for row in sorted(results, key=lambda r: r["key"]):
        a = row.get(first, None)
        b = row.get(second, None)
        if not a or not b:
            continue
        texts = [f"{v['title']}（{v['subtitle']}）" for v in (a, b)]
        if texts[0] == texts[1]:
            continue
        swap = memories_titles.variant(row["key"], 2) == 1
        rows.append((f"{row['user']}|{row['key']}", *(texts[::-1] if swap else texts),
                     f"{second}-first" if swap else f"{first}-first"))
    memories_titles.write_blind(rows, out)


def finished(ids, rows):
    """The rows of an interrupted run worth keeping: in this sample with the same
    inputs (ids: {(user, key): input_id}; a row whose story now has other photos, or
    is asked for other versions, is written again), and not a fall-back because the
    server could not be reached (stage 5 v3: three timeouts), a key photo got no
    description, or one's check against the text (--look) got no answer: all are asked again."""
    def retry(row):
        return any(written.get("caption_failed") or written.get("look_failed") or (written.get("source") == "template" and all(
            p.startswith("模型不可用") for attempt in written.get("rejected", []) for p in attempt))
            for written in (row.get(v) for v in VARIANTS) if written)
    return [r for r in rows if r.get("input_id") is not None and ids.get((r["user"], r["key"])) == r["input_id"]
            and not retry(r)]


def in_order(stories, rows):
    """rows in the sample's order."""
    place = {(s["user"], s["key"]): i for i, s in enumerate(stories)}
    return sorted(rows, key=lambda r: place[(r["user"], r["key"])])


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--stories", required=True, help="stage 4's shown stories (memories_pipeline JSON)")
    parser.add_argument("--url", default="http://127.0.0.1:8090", help="llama-server on this machine")
    parser.add_argument("--allow-remote-model", action="store_true", help="let --url name another machine; it is sent the photos")
    parser.add_argument("--per-kind", type=int, default=PER_KIND)
    runs = os.path.join(datasets.ROOT, "runs", "memories")
    parser.add_argument("--signals", default=os.path.join(runs, "camroll-signals.csv"))
    parser.add_argument("--trips", default=os.path.join(runs, "camroll-trips.json"))
    parser.add_argument("--captions", default=os.path.join(runs, "stage5-captions.json"))
    parser.add_argument("--out", default=os.path.join(runs, "stage5.json"))
    parser.add_argument("--exclude", nargs="*", default=[], help="earlier results files: their stories are not sampled again")
    parser.add_argument("--variants", nargs="+", choices=VARIANTS, default=list(VARIANTS))
    parser.add_argument("--kinds", nargs="+", help="only these kinds (stage 5 v4: no trip was left unjudged)")
    parser.add_argument("--look", action="store_true", help="look at each key photo again with the written text, rewrite doubts (G5)")
    parser.add_argument("--resume", action="store_true",
                        help="keep the stories --out already holds for this sample, write only the rest")
    args = parser.parse_args()
    variants = tuple(v for v in VARIANTS if v in args.variants)
    with open(args.stories, encoding="utf-8") as file:
        shown = [s for s in json.load(file) if not args.kinds or s["kind"] in args.kinds]
    stories = sample(shown, args.per_kind, judged_keys(args.exclude))
    print(f"{len(stories)} stories: {dict(collections.Counter(s['kind'] for s in stories))}", flush=True)
    context = Context.load(args.signals, args.trips)
    client = memories_titles.LlamaClient(args.url, timeout=600, allow_remote=args.allow_remote_model)
    captions = Captions(args.captions, client)

    kept = []
    if args.resume and os.path.exists(args.out):
        ids = {(s["user"], s["key"]): input_id(s, context, variants, args.look) for s in stories}
        with open(args.out, encoding="utf-8") as file:
            kept = finished(ids, json.load(file)["stories"])
        print(f"resuming: {len(kept)} stories kept from {args.out}", flush=True)
    kept_keys = {(r["user"], r["key"]) for r in kept}
    todo = [s for s in stories if (s["user"], s["key"]) not in kept_keys]

    def save(results, done=False):
        results = in_order(stories, kept + results)
        report = {"summary": summary(results, captions, variants) if done else None, "complete": done,
                  "excluded": args.exclude, "stories": results}
        with open(args.out, "w", encoding="utf-8", newline="\n") as file:
            json.dump(report, file, ensure_ascii=False, indent=1)
        return report

    report = save(generate(todo, context, client, captions, variants, on_story=save, check=args.look), done=True)
    results = report["stories"]
    write_sheets(results, os.path.splitext(args.out)[0], variants)
    print(json.dumps(report["summary"], ensure_ascii=False, indent=1))


def write_sheets(results, stem, variants):
    """The blind sheets for the variants that were generated: model against template for
    the first of them (captioned when run), and captioned against structured when both were."""
    shown = "captioned" if "captioned" in variants else variants[0]
    memories_titles.blind_sheet([{**r, **r[shown]} for r in results], stem + "-model-vs-template.csv")
    if "captioned" in variants and "structured" in variants:
        pair_sheet(results, stem + "-captioned-vs-structured.csv", "captioned", "structured")


if __name__ == "__main__":
    main()
