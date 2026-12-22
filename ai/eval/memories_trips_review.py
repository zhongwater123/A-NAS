"""A blind review page of camroll trips: the first R5 against R5 v3 (development only).

R5 v3 (memories_trips_v3) finds 138 trips in camroll where the first R5
found 49; 93% of the old trip days are in new trips. Whether the new ones are
real trips, and whether the old ones v3 dropped should have stayed, only a
person can say. The page shows, in an order fixed by a hash, a sample of:

- both: v3 trips that overlap an old trip (shown as v3 cuts them);
- new: v3 trips sharing no day with an old trip;
- old: old trips sharing no day with a v3 trip (shown as the first R5 cut them);
- outing: v3 outings (10-50 km).

The page does not say which rule an item comes from. For each it shows the
photos (at most MAX_SHOWN, evenly spread), a few photos before and after in
grey, and the place names of each day, and asks: is this an outing away from
where the person lives (overnight or a day trip), and if so, are the photos
the right ones. camroll is public Flickr data; no private photo is shown.
The answer key (which rule, which library) goes to a separate file.

Each trip has a stable id (a hash of its library, kind, span and photos), and the page,
its browser storage, its export and the key carry the sample's id (a hash of
the trips it shows, in order). A page regenerated with another sample therefore
starts blank, and --score refuses answers exported from another sample.

With --score, the answers a reviewer exported are scored against the key: per
stratum, the share judged a trip with its one-sided 95% Wilson lower bound,
the share of those whose photos were right, and the precision of v3 trips
weighted by how many trips each stratum holds.

    python -m eval.memories_trips_review --out /datasets/labels/r5v3 [--new 30 --both 15]
    python -m eval.memories_trips_review --out /datasets/labels/r5v3 --score r5v3-review-<sample>.json
"""

import argparse
import collections
import hashlib
import html
import json
import os

from eval import datasets, memories_label, memories_signals, memories_trips as v1, memories_trips_v3 as v3
from eval.memories_types import wilson_lower

MAX_SHOWN = 48
CONTEXT = 4


def overlaps(a, b):
    return a["start"].date() <= b["end"].date() and b["start"].date() <= a["end"].date()


def strata(old, new):
    """[(stratum, library, record)]."""
    out = []
    for library in sorted(set(old) | set(new)):
        olds = old.get(library, [])
        news = [t for t in new.get(library, []) if t["kind"] == "trip"]
        out += [("both" if any(overlaps(t, o) for o in olds) else "new", library, t) for t in news]
        out += [("old", library, o) for o in olds if not any(overlaps(o, t) for t in news)]
        out += [("outing", library, t) for t in new.get(library, []) if t["kind"] == "outing"]
    return out


def ranked(items, salt):
    return sorted(items, key=lambda item: hashlib.sha256(f"{salt}:{item[1]}:{item[2]['start']}".encode()).hexdigest())


def trip_id(library, record):
    """The same trip gets the same id in every sample: T01 is only its place on one page. The photos are
    part of it: a trip of the same span with other photos is another question, and old answers do not fit it."""
    text = "|".join((library, record.get("kind", "trip"), record["start"].isoformat(), record["end"].isoformat(),
                     *sorted(record["photos"])))
    return "t" + hashlib.sha256(text.encode()).hexdigest()[:12]


def sample_key(picks):
    """The key of one sample: its id (from the trips shown, in order) and, per trip id, what the page
    showed it as (T01, ...) with the stratum, library and span scoring needs."""
    items = {}
    for n, (stratum, library, record) in enumerate(picks, 1):
        if trip_id(library, record) in items:
            raise ValueError(f"two trips of one sample share an id: {library} {record['start']}")
        items[trip_id(library, record)] = {
            "label": f"T{n:02d}", "stratum": stratum, "library": library, "kind": record.get("kind", "trip"),
            "start": record["start"].isoformat(), "end": record["end"].isoformat(),
            "photos": len(record["photos"]), "days": record["days"]}
    sample = hashlib.sha256(json.dumps(list(items)).encode()).hexdigest()[:12]
    return {"sample": sample, "items": items}


def checked_answers(key, exported):
    """The answers of an export when they belong to this key's sample; anything else is refused."""
    if not key.get("sample"):
        raise SystemExit("key.json has no sample id: regenerate the page, answers cannot be bound to it")
    if exported.get("sample") != key["sample"]:
        raise SystemExit(f"these answers are for sample {exported.get('sample')!r}, the key is sample "
                         f"{key['sample']!r}: score them against their own key")
    answers = exported.get("answers") or {}
    unknown = sorted(set(answers) - set(key["items"]))
    if unknown:
        raise SystemExit(f"{len(unknown)} answered trips are not in sample {key['sample']}: {', '.join(unknown[:5])}")
    return answers


def place_name(photo, index, destinations):
    place, _ = index.nearest(photo.lat, photo.lon)
    if place is None:
        return None
    return destinations.local_name(place.id) or destinations.get(destinations(place)) or place.name


def names(photos, index, destinations, top):
    counts = collections.Counter(name for name in (place_name(p, index, destinations) for p in photos
                                                   if p.lat is not None) if name)
    return "、".join(name for name, _c in counts.most_common(top))


def usual_places(members, index, destinations, top=3):
    """The places on most of a person's located days, with their share; neither rule's home."""
    days = collections.defaultdict(set)
    for photo in members:
        if photo.lat is not None and photo.taken_at is not None:
            name = place_name(photo, index, destinations)
            if name:
                days[name].add(photo.taken_at.date())
    located = len({d for ds in days.values() for d in ds}) or 1
    ranked_names = sorted(days.items(), key=lambda kv: -len(kv[1]))[:top]
    return "、".join(f"{name} {round(100 * len(ds) / located)}%" for name, ds in ranked_names)


PAGE = """<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>行程评审 · camroll</title>
<style>
body{{font:14px/1.6 system-ui,"Microsoft YaHei",sans-serif;margin:0;background:#f6f6f4;color:#222}}
header{{position:sticky;top:0;background:#fff;border-bottom:1px solid #ddd;padding:10px 16px;z-index:2}}
.item{{background:#fff;margin:14px 16px;padding:12px 14px;border:1px solid #e2e2dd;border-radius:8px}}
.item.done{{border-color:#9cc59c}}
h2{{font-size:15px;margin:0 0 6px}}
.day{{color:#555;margin:6px 0 2px;font-size:13px}}
.strip{{display:flex;flex-wrap:wrap;gap:3px}}
img{{height:84px;border-radius:3px;background:#ddd}}
.ctx img{{opacity:.35;height:64px}}
.ctx{{margin:6px 0;color:#888;font-size:12px}}
.usual{{color:#7a5a00;font-size:13px;margin-bottom:4px}}
.q{{margin-top:8px;display:flex;flex-wrap:wrap;gap:6px;align-items:center}}
.q b{{min-width:11em}}
button.o{{font:inherit;padding:3px 10px;border:1px solid #bbb;background:#fafafa;border-radius:14px;cursor:pointer}}
button.o.on{{background:#2a6fd6;color:#fff;border-color:#2a6fd6}}
input.note{{flex:1;min-width:12em;font:inherit;padding:3px 6px}}
</style></head><body>
<header><b>行程评审 · camroll（公开数据）</b> · 样本 {sample_text} · 共 {count} 段 · <span id="done"></span>
<button id="export">导出 JSON</button><br>
每段是系统认为的一次“出门”。看照片和每天的地点，回答两个问题。灰色的是前后的照片，供判断起止。
“常拍的地方”是这个人所有照片里按拍照天数最多的几个地点，帮你猜他住哪。<br>
<b>是不是一次出门</b>：离开平时住的地方去别处（旅行、走亲戚、出差、一日游都算）；在住处附近的日常活动不算。拿不准选“说不准”。</header>
{body}
<script>
const SAMPLE = {sample}, KEY = "r5v3-review-" + SAMPLE, IDS = {ids};
let answers = JSON.parse(localStorage.getItem(KEY) || "{{}}");
function save() {{ localStorage.setItem(KEY, JSON.stringify(answers)); paint(); }}
function paint() {{
  let n = 0;
  document.querySelectorAll(".item").forEach(el => {{
    const a = answers[el.dataset.id] || {{}};
    el.querySelectorAll("button.o").forEach(b => b.classList.toggle("on", a[b.dataset.q] === b.dataset.v));
    const note = el.querySelector("input.note"); if (document.activeElement !== note) note.value = a.note || "";
    const done = a.trip && (a.trip !== "yes" || a.span);
    el.classList.toggle("done", !!done); if (done) n++;
  }});
  document.getElementById("done").textContent = "已判 " + n + " / " + IDS.length;
}}
document.querySelectorAll("button.o").forEach(b => b.addEventListener("click", () => {{
  const id = b.closest(".item").dataset.id; answers[id] = answers[id] || {{}};
  answers[id][b.dataset.q] = b.dataset.v; save();
}}));
document.querySelectorAll("input.note").forEach(i => i.addEventListener("input", () => {{
  const id = i.closest(".item").dataset.id; answers[id] = answers[id] || {{}}; answers[id].note = i.value; save();
}}));
document.getElementById("export").addEventListener("click", () => {{
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify({{sample: SAMPLE, answers}}, null, 1)], {{type: "application/json"}}));
  a.download = "r5v3-review-" + SAMPLE + ".json"; a.click();
}});
paint();
</script></body></html>"""

QUESTIONS = (
    ("trip", "是不是一次出门", (("yes", "是"), ("no", "不是"), ("unsure", "说不准"))),
    ("span", "如果是：照片范围对吗", (("right", "对"), ("extra", "多了别的日子的照片"), ("missing", "灰色里有该算进来的"),
                              ("unsure", "说不准"))),
)


def page(key, body):
    return PAGE.format(count=len(key["items"]), body=body, ids=json.dumps(list(key["items"])),
                       sample=json.dumps(key["sample"]), sample_text=html.escape(key["sample"]))


def score(key, answers):
    """Per stratum: judged, trip, share, lower bound, span right; and v3 precision weighted by stratum size."""
    report = {}
    for stratum in sorted({v["stratum"] for v in key["items"].values()}):
        ids = [i for i, v in key["items"].items() if v["stratum"] == stratum]
        given = [answers.get(i, {}) for i in ids]
        judged = [a for a in given if a.get("trip") in ("yes", "no")]
        trips = [a for a in judged if a["trip"] == "yes"]
        spans = collections.Counter(a.get("span", "none") for a in trips)
        report[stratum] = {"items": len(ids), "judged": len(judged), "unsure": sum(a.get("trip") == "unsure" for a in given),
                           "trip": len(trips), "share": round(len(trips) / len(judged), 3) if judged else None,
                           "lower95": round(wilson_lower(len(trips), len(judged)), 3),
                           "span": dict(spans),
                           "span_right": round(spans["right"] / len(trips), 3) if trips else None}
    weights = {s: key["available"].get(s, 0) for s in ("both", "new")}
    if all(report.get(s, {}).get("share") is not None for s in weights) and sum(weights.values()):
        report["v3_trip_precision"] = round(sum(report[s]["share"] * w for s, w in weights.items())
                                            / sum(weights.values()), 3)
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--out", required=True)
    parser.add_argument("--new", type=int, default=30)
    parser.add_argument("--both", type=int, default=15)
    parser.add_argument("--geonames", default=os.path.join(datasets.ROOT, "geonames"))
    parser.add_argument("--score", help="answers exported from the page")
    args = parser.parse_args()
    if args.score:
        with open(os.path.join(args.out, "key.json"), encoding="utf-8") as file:
            key = json.load(file)
        with open(args.score, encoding="utf-8") as file:
            answers = checked_answers(key, json.load(file))
        report = {"sample": key["sample"], **score(key, answers)}
        with open(os.path.join(args.out, "score.json"), "w", encoding="utf-8") as file:
            json.dump(report, file, ensure_ascii=False, indent=1)
        print(json.dumps(report, ensure_ascii=False, indent=1))
        return
    places = memories_signals.load_places(os.path.join(args.geonames, "cities1000.zip"))
    index = memories_signals.PlaceIndex(places)
    destinations = v1.load_destinations(args.geonames, places)
    photos = v1.camroll_photos()
    by_library = collections.defaultdict(list)
    for photo in photos:
        by_library[photo.library].append(photo)
    new = {library: v3.library_trips(members, index, destinations, group=destinations)[0]
           for library, members in by_library.items()}
    old = v1.trips(photos, index, destinations, group=destinations)
    found = strata(old, new)
    picks = (ranked([f for f in found if f[0] == "both"], "both")[: args.both]
             + ranked([f for f in found if f[0] == "new"], "new")[: args.new]
             + [f for f in found if f[0] in ("old", "outing")])
    picks = ranked(picks, "order")
    files = {}
    for library in by_library:
        for name, _taken in memories_label.read_stream(datasets.ROOT, library):
            files[f"camroll:{library}/{os.path.splitext(name)[0]}"] = (library, name)
    key = sample_key(picks)
    parts, usual = [], {}
    for _stratum, library, record in picks:
        item = trip_id(library, record)
        label = key["items"][item]["label"]
        members = by_library[library]
        timeline = sorted((p for p in members if p.taken_at is not None), key=lambda p: (p.taken_at, p.key))
        inside = set(record["photos"])
        positions = [i for i, p in enumerate(timeline) if p.key in inside]
        first, last = positions[0], positions[-1]
        shown = [timeline[i] for i in positions]
        if len(shown) > MAX_SHOWN:
            step = len(shown) / MAX_SHOWN
            shown = [shown[int(i * step)] for i in range(MAX_SHOWN)]

        def img(photo):
            library_name = files.get(photo.key)
            if not library_name:
                return ""
            src = f"../../{memories_label.CAMROLL}/{library_name[0]}/images/{html.escape(library_name[1])}"
            return f'<img loading="lazy" src="{src}" title="{photo.taken_at:%Y-%m-%d %H:%M}">'

        before = timeline[max(0, first - CONTEXT): first]
        after = timeline[last + 1: last + 1 + CONTEXT]
        day_parts = []
        by_day = collections.OrderedDict()
        for photo in shown:
            by_day.setdefault(photo.taken_at.date(), []).append(photo)
        names_by_day = collections.defaultdict(collections.Counter)
        for i in positions:
            photo = timeline[i]
            if photo.lat is not None:
                name = place_name(photo, index, destinations)
                if name:
                    names_by_day[photo.taken_at.date()][name] += 1
        for day, day_photos in by_day.items():
            day_names = "、".join(n for n, _c in names_by_day[day].most_common(3)) or "（无定位）"
            day_parts.append(f'<div class="day">{day:%Y-%m-%d} · {html.escape(day_names)}</div>'
                             f'<div class="strip">{"".join(img(p) for p in day_photos)}</div>')
        if library not in usual:
            usual[library] = usual_places(members, index, destinations)

        def context(label, photos):
            if not photos:
                return ""
            where = names(photos, index, destinations, 2)
            where = f" · {html.escape(where)}" if where else ""
            return (f'<div class="ctx">{label}{where}）<div class="strip">'
                    f'{"".join(img(p) for p in photos)}</div></div>')

        ctx_before = context(f"之前（{before[0].taken_at:%Y-%m-%d} 起" if before else "", before)
        ctx_after = context(f"之后（到 {after[-1].taken_at:%Y-%m-%d}" if after else "", after)
        questions = "".join(
            f'<div class="q"><b>{label}</b>' + "".join(
                f'<button class="o" data-q="{q}" data-v="{v}">{text}</button>' for v, text in options) + "</div>"
            for q, label, options in QUESTIONS)
        span = f'{record["start"]:%Y-%m-%d} 至 {record["end"]:%Y-%m-%d}，{record["days"]} 天，{len(record["photos"])} 张'
        parts.append(f'<div class="item" data-id="{item}"><h2>{label} · {span}</h2>'
                     f'<div class="usual">常拍的地方：{html.escape(usual[library]) or "（无定位）"}</div>{ctx_before}{"".join(day_parts)}'
                     f'{ctx_after}{questions}<div class="q"><b>备注（可不填）</b><input class="note"></div></div>')
    os.makedirs(args.out, exist_ok=True)
    with open(os.path.join(args.out, "trips.html"), "w", encoding="utf-8") as file:
        file.write(page(key, "\n".join(parts)))
    with open(os.path.join(args.out, "key.json"), "w", encoding="utf-8") as file:
        json.dump({**key, "available": collections.Counter(f[0] for f in found)}, file, ensure_ascii=False, indent=1)
    print(json.dumps({"sample": key["sample"], "items": len(picks),
                      "by_stratum": collections.Counter(v["stratum"] for v in key["items"].values()),
                      "available": collections.Counter(f[0] for f in found)}, ensure_ascii=False))


if __name__ == "__main__":
    main()
