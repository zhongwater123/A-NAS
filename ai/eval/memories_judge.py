"""Stage 5's judging page and its scores: G2 captions, G4 truthfulness, G3 blind choice.

One self-contained page over memories_generate's output. For each story it
shows the key photos (thumbnails written into the page) with their G2
captions, and the story's three titles and storylines (the model with
captions, the model with dates and places only, G1's template) as 甲, 乙, 丙
in an order fixed by a hash of the key, so the judge cannot tell which is
which. The judge marks:

- each caption: 全对 or 有错 (G2's gate: the share all right, Wilson lower bound >= 80%);
- each title and storyline: 属实 or 有不实 (G4's gate on titles that passed the
  checks: the share true, lower bound >= 80%), and for 有不实 where (REASONS,
  any number of them) or a note, before the story counts as judged;
- which of the three reads best, or 差不多 (G3: does the model beat the
  template; G2: do captions help the model).

Answers stay in the browser and export as JSON; `score` reads that file.

    python -m eval.memories_judge page --results runs/memories/stage5.json --out D:\\A-NAS-datasets\\labels\\s5
    python -m eval.memories_judge score --results runs/memories/stage5.json --judged s5.json
"""

import argparse
import collections
import hashlib
import html
import json
import os
import random

from eval import datasets, memories_calibrate, memories_pairs, memories_titles
from eval.memories_types import wilson_lower

VERSIONS = ("captioned", "structured", "template")
LABELS = "甲乙丙"


def model_order(key):
    """The two model versions as 甲, 乙 for this story (truth-only pages)."""
    pair = ["captioned", "structured"]
    return pair if memories_titles.variant(key, 2) == 0 else pair[::-1]


def order(key):
    """The versions in the order 甲, 乙, 丙 for this story."""
    shift = memories_titles.variant(key, 6)
    permutations = [(0, 1, 2), (0, 2, 1), (1, 0, 2), (1, 2, 0), (2, 0, 1), (2, 1, 0)]
    return [VERSIONS[i] for i in permutations[shift]]


def version_text(row, version):
    if version == "template":
        title, subtitle = row["template_title"], row["template_subtitle"]
        segments = []
    else:
        written = row[version]
        title, subtitle, segments = written["title"], written["subtitle"], written["segments"]
    return title, subtitle, [s.get("line", "") for s in segments if s.get("line")]


def card_text(row):
    """The story's card: the captioned version's (each key photo with its caption) when
    the run wrote it, else the structured version's (memories_generate --variants structured)."""
    for version in ("captioned", "structured"):
        if row.get(version):
            return row[version]["card"]
    raise ValueError(f"{row['user']}|{row['key']}: no model version to judge")


def key_photos(row):
    """[(ref, caption)] from the card's photo lines."""
    found = []
    for line in card_text(row).splitlines():
        if line.startswith("- p"):
            ref, _, rest = line[2:].partition("；")
            found.append((ref, rest))
    return found


PAGE = """<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>回忆标题评审</title>
<style>
body{{font:15px/1.6 system-ui,sans-serif;margin:0;background:#f4f4f4;color:#222}}
header{{position:sticky;top:0;background:#fff;border-bottom:1px solid #ddd;padding:10px 16px;z-index:2}}
header .bar{{display:flex;flex-wrap:wrap;align-items:center;gap:12px}}
header .rule{{font-size:13px;color:#555;margin-top:4px}}
#progress{{flex:1;min-width:120px;height:8px;background:#e6e6e6;border-radius:4px;overflow:hidden}}
#progress i{{display:block;height:100%;width:0;background:#2a6fd6}}
button{{font:inherit;font-size:14px;padding:3px 10px;border:1px solid #bbb;border-radius:6px;background:#fff;cursor:pointer}}
button.on{{background:#2a6fd6;color:#fff;border-color:#2a6fd6}}
.story{{background:#fff;margin:14px 16px;padding:14px;border-radius:8px}}
.story.done{{opacity:.6}}
.story.again{{background:#fff4e5;font-size:14px}}
.kind{{color:#666;font-size:13px}}
.note{{color:#8a5a00;background:#fff7e6;font-size:13px;padding:2px 8px;border-radius:4px;margin:4px 0 8px;display:inline-block}}
.photos{{display:flex;gap:10px;flex-wrap:wrap}}
.photo{{flex:1;min-width:200px;max-width:340px}}
.photo img{{width:100%;max-height:240px;object-fit:contain;background:#eee;border-radius:4px}}
.photo .cap{{font-size:14px;margin:4px 0}}
.titles{{display:grid;gap:10px;margin-top:12px}}
.version{{border:1px solid #e3e3e3;border-radius:6px;padding:8px 10px}}
.version .t{{font-weight:600}}
.version .s{{color:#555}}
.version ul{{margin:4px 0 6px 18px;padding:0;color:#333;font-size:14px}}
.row{{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-top:6px}}
.facts{{font-size:14px;background:#f6f8fa;border-radius:6px;padding:6px 10px;margin:4px 0 8px}}
.facts div{{margin:1px 0}}
details.picks{{margin:8px 0}}
details.picks summary{{cursor:pointer;color:#2a6fd6;font-size:14px}}
details.picks .strip{{display:flex;flex-wrap:wrap;gap:6px;margin-top:6px}}
details.picks img{{height:110px;border-radius:3px;background:#eee}}
[hidden]{{display:none!important}}
.why{{margin-top:6px;padding:6px 8px;background:#fff5f5;border-radius:6px;font-size:13px}}
.why .row{{margin-top:4px}}
.why button{{font-size:13px;padding:2px 8px}}
.why button.on{{background:#c0392b;border-color:#c0392b;color:#fff}}
.why input{{display:block;width:100%;box-sizing:border-box;margin-top:6px;font:inherit;padding:4px 6px;border:1px solid #ccc;border-radius:4px}}
.why .need{{color:#b45309}}
</style></head><body>
<header>{banner}<div class="bar"><b>回忆标题评审</b><span id="done"></span><div id="progress"><i></i></div><button id="export">导出 JSON</button></div>
<div class="rule">{rule}</div></header>
{body}
<script>
const STORIES = {stories_json};
const KEY = "{storage_key}";
let answers = {{}};
try {{ answers = JSON.parse(localStorage.getItem(KEY) || "{{}}"); }} catch (e) {{}}
function save() {{ try {{ localStorage.setItem(KEY, JSON.stringify(answers)); }} catch (e) {{}} }}
function explained(a, l) {{
  return ((a.why || {{}})[l] || []).length > 0 || ((a.notes || {{}})[l] || "").trim() !== "";
}}
function complete(s) {{
  const a = answers[s.id] || {{}};
  const truth = a.truth || {{}};
  return !!(s.refs.every(r => (a.captions || {{}})[r]) && s.labels.every(l => truth[l] && (truth[l] !== "false" || explained(a, l)))
            && (a.best || !s.best));
}}
function paint() {{
  document.querySelectorAll("button[data-k]").forEach(b => {{
    const a = answers[b.dataset.k] || {{}};
    const group = b.dataset.g, item = b.dataset.i;
    const value = group === "best" ? a.best : ((a[group] || {{}})[item]);
    b.classList.toggle("on", group === "why" ? (value || []).includes(b.dataset.v) : value === b.dataset.v);
  }});
  document.querySelectorAll("div.why").forEach(d => {{
    const a = answers[d.dataset.k] || {{}};
    const untrue = (a.truth || {{}})[d.dataset.i] === "false";
    d.hidden = !untrue;
    d.querySelector(".need").hidden = !untrue || explained(a, d.dataset.i);
  }});
  let done = 0;
  STORIES.forEach(s => {{ const ok = complete(s); done += ok; document.getElementById(s.dom).classList.toggle("done", ok); }});
  document.getElementById("done").textContent = "已评 " + done + " / " + STORIES.length;
  document.querySelector("#progress i").style.width = (100 * done / STORIES.length) + "%";
}}
document.querySelectorAll("button[data-k]").forEach(b => b.addEventListener("click", () => {{
  const a = answers[b.dataset.k] = answers[b.dataset.k] || {{}};
  if (b.dataset.g === "best") a.best = b.dataset.v;
  else if (b.dataset.g === "why") {{
    const picked = (a.why = a.why || {{}})[b.dataset.i] = a.why[b.dataset.i] || [];
    const at = picked.indexOf(b.dataset.v);
    if (at >= 0) picked.splice(at, 1); else picked.push(b.dataset.v);
  }}
  else (a[b.dataset.g] = a[b.dataset.g] || {{}})[b.dataset.i] = b.dataset.v;
  save(); paint();
}}));
document.querySelectorAll("div.why input").forEach(input => {{
  const d = input.closest("div.why");
  input.value = ((answers[d.dataset.k] || {{}}).notes || {{}})[d.dataset.i] || "";
  input.addEventListener("input", () => {{
    const a = answers[d.dataset.k] = answers[d.dataset.k] || {{}};
    (a.notes = a.notes || {{}})[d.dataset.i] = input.value;
    save(); paint();
  }});
}});
// Reasons and notes go out only for versions still marked 有不实: a version
// switched back to 属实 keeps them in the browser (a slip back is cheap) but not in the export.
function exported(a) {{
  if (!a) return null;
  const out = JSON.parse(JSON.stringify(a));
  ["why", "notes"].forEach(g => Object.keys(out[g] || {{}}).forEach(l => {{
    if ((out.truth || {{}})[l] !== "false" || (g === "notes" && !out[g][l].trim())) delete out[g][l];
  }}));
  return out;
}}
document.getElementById("export").addEventListener("click", () => {{
  const data = {{stories: STORIES.map(s => ({{key: s.key, user: s.user, order: s.order, answers: exported(answers[s.id])}}))}};
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 1)], {{type: "application/json"}}));
  a.download = "{download}"; document.body.appendChild(a); a.click(); a.remove();
}});
paint();
</script></body></html>"""

KIND_NAMES = {"event": "事件", "trip": "旅行", "on_this_day": "那年今日"}

# Where a version is untrue, asked once it is marked 有不实 (2026-11-20:
# "选不实的时候，要有一个解释可以选"); any number of them, or a note. They follow
# the rule's own cases, plus R5's two open questions: a transit stop or a place
# near home named as the trip's destination ("destination").
REASONS = (
    ("relation", "人物或关系看不出（全家、夫妻、我们）"),
    ("activity", "做的事或场景照片里没有"),
    ("time", "时段、季节或节日不对"),
    ("place", "地名或国家写错"),
    ("destination", "地名没错，但不该算这次的目的地（中转、家附近）"),
    ("count", "数字不对（天数、张数、第几次）"),
    ("object", "照片里的东西、景点认错"),
    ("caption", "跟着照片描述写错了"),
    ("other", "其他（写在备注里）"),
)


def why_block(story_key, label):
    """The reasons and a note for one version, shown while it is marked 有不实."""
    k, i = html.escape(story_key, quote=True), html.escape(label, quote=True)
    return (f'<div class="why" data-k="{k}" data-i="{i}" hidden>不实在哪（可多选）：'
            f'<span class="need">至少选一个原因或写一句备注，这个故事才算评完</span>'
            f'<div class="row">{buttons(story_key, "why", label, REASONS)}</div>'
            f'<input type="text" placeholder="备注（可选）：哪一句、哪里不对" aria-label="{i} 的备注"></div>')


def buttons(story_key, group, item, choices):
    k = html.escape(story_key, quote=True)
    return "".join(f'<button data-k="{k}" data-g="{group}" data-i="{html.escape(item, quote=True)}" data-v="{value}">{text}</button>'
                   for value, text in choices)


def card_facts(row):
    """The card's lines other than the photos and the reference title: what the
    model was told (dates, days, destinations with their days, 到访 for a repeat
    visit), which is what a title may rest on besides the photos."""
    return [line for line in card_text(row).splitlines()
            if line and not line.startswith("- p") and not line.startswith("参考标题")]


def thumbnails(keys, edge):
    """{key: data URI} for camroll keys (their archives) and PhotoBench keys
    (the extracted originals, which never leave this machine)."""
    import base64
    import io

    from PIL import Image, ImageOps

    from eval import memories_generate
    camroll = {k for k in keys if k.startswith("camroll:")}
    found = memories_pairs.thumbnails(None, camroll, edge=edge) if camroll else {}
    for key in set(keys) - camroll:
        with Image.open(io.BytesIO(memories_generate.photo_bytes(key))) as opened:
            image = ImageOps.exif_transpose(opened).convert("RGB")
        image.thumbnail((edge, edge), Image.Resampling.LANCZOS)
        out = io.BytesIO()
        image.save(out, format="JPEG", quality=memories_pairs.THUMB_QUALITY)
        found[key] = "data:image/jpeg;base64," + base64.b64encode(out.getvalue()).decode("ascii")
    return found


def photo_count(row):
    """The story's photos as its card states them (照片：共 N 张), or None."""
    for line in card_text(row).splitlines():
        if line.startswith("照片：共 "):
            return int(line.split("共 ")[1].split(" 张")[0])
    return None


def recover_key_photos(row, captions):
    """The photo keys behind the card's p1.. lines. A row written before
    memories_generate stored them is matched through the caption cache: the
    caption each photo got must be the one its card line ends with. Stage 4's
    JSON is not used: it is rewritten when stage 4 reruns, and a page built from
    a newer one showed other photos under the judged captions (2026-11-16)."""
    lines = key_photos(row)
    keys = row.get("key_photos")
    if not keys:
        by_text = {}
        for key, cached in captions.items():
            if cached.get("caption") and key.startswith(f"camroll:{row['user']}/"):
                for text in on_card(cached["caption"]):
                    by_text.setdefault(text, set()).add(key)
        keys = []
        for ref, text in lines:
            found = by_text.get(text.split("；")[-1], set())
            if len(found) != 1:
                raise ValueError(f"{row['user']}|{row['key']} {ref}: no single photo has the caption on its card")
            keys.append(next(iter(found)))
    captioned = bool(row.get("captioned"))  # a structured card has no captions to match
    # Nor has the line of a photo that had no caption then; another story's run may have got one since.
    failed = (row.get("captioned") or {}).get("caption_failed") or ()
    for (ref, text), key in zip(lines, keys, strict=True):
        if ref in failed:
            continue
        cached = (captions.get(key) or {}).get("caption")
        if captioned and cached and not any(text.endswith(version) for version in on_card(cached)):
            raise ValueError(f"{row['user']}|{row['key']} {ref}: {key}'s caption is not the one on the card")
    return keys


def on_card(caption):
    """How a cached caption can read on a card: masked as memories_titles.card writes it
    now, or as it was before the masking (older results)."""
    return {caption, memories_titles.masked_caption(caption)}


def on_page(row, only):
    return only is None or f"{row['user']}|{row['key']}" in only


def page_photos(results, captions, picks=None, only=None):
    """Every photo key write_page would show: each story's key photos, recovered the way
    write_page does it, and the picks strips."""
    rows = [row for row in results if on_page(row, only)]
    shown = {key for row in rows for key in recover_key_photos(row, captions)}
    return shown | {key for row in rows for key in (picks or {}).get(f"{row['user']}|{row['key']}", ())}


FULL_RULE = ("每个故事先看照片和照片下的描述：描述和画面一致选“全对”，有一处不对选“有错”。"
             "再看甲乙丙三个标题和故事线：内容和照片、日期、地点都对得上选“属实”，有编的、数错的、地名写错的选“有不实”。"
             "最后选三个里你最想在相册里看到的一个，分不出就选“差不多”。答案自动存在这个浏览器里。")
# The user's definition, 2026-11-16: "一家人在散步" that neither photo nor card shows "算不实";
# A, the same day, as the user had judged the recheck: the photo decides, captions are no evidence.
# Two examples added for stage 5 v4: the v3 recheck turned on exactly these.
TRUTH_RULE = ("只判模型写的标题和故事线是否属实。口径（用户，2026-11-16）：每一句都要能在照片或卡片上找到依据；"
              "照片里看不出来的内容，比如“一家人在散步”，听起来再合理也算“有不实”。"
              "照片里看不出来的关系（一家人、夫妻）算“有不实”；照片里看不出来的时段（白天写成夜里）也算“有不实”。"
              "数错、地名或国家写错也算“有不实”。"
              "以照片为准：日期、地点、张数以卡片为依据；照片下的描述是模型自己写的，不算依据，描述写错了、故事跟着写，"
              "也算“有不实”。选了“有不实”，再点不实在哪（可多选），也可以写一句备注。答案自动存在这个浏览器里。")


RULE_EVERY = 30


def spread(rows, seed):
    """rows shuffled with a fixed seed, each kind spread evenly over the page,
    so that any first part of it is a random sample of every kind."""
    by_kind = collections.defaultdict(list)
    for row in sorted(rows, key=lambda r: (r["kind"], r["user"], r["key"])):
        by_kind[row["kind"]].append(row)
    placed = []
    for kind in sorted(by_kind):
        group = by_kind[kind]
        random.Random(f"{seed}:{kind}").shuffle(group)  # noqa: S311  a repeatable order, not a secret
        placed += [((i + 0.5) / len(group), kind, row) for i, row in enumerate(group)]
    return [row for _position, _kind, row in sorted(placed, key=lambda item: item[:2])]


def answer_id(row, versions, photo_keys, truth_only):
    """What a story's answers are saved under in the browser: the story and a hash of what
    was judged (the versions in the order shown, the card, the photos, and which rule). An
    answer counts for exactly that: on a page built again with the versions in another order
    or with other titles, 甲 is another text, and the story is asked again. The earlier
    answers stay in the browser, and come back with the page they were given on."""
    shown = [[[version, *version_text(row, version)] for version in versions], card_text(row), photo_keys, truth_only]
    digest = hashlib.sha256(json.dumps(shown, ensure_ascii=False).encode()).hexdigest()[:12]
    return f"{row['user']}|{row['key']}#{digest}"


def write_page(results, captions, out, only=None, storage_key="s5-judging", name="stage5.html", banner="",
               truth_only=False, seed=None, facts=False, picks=None):
    """One self-contained page; returns its path and the stories on it.
    captions: memories_generate's caption cache, to check each photo against
    its card. only: story keys to show (the numbering stays the full page's).
    truth_only: just the model versions the results hold (one or two), 属实
    or not, under the user's definition; no caption or best-of-three questions.
    seed: shuffle with it and spread the kinds evenly (see spread).
    facts: show the card's facts (card_facts). picks: {story key: [photo keys]},
    every photo the story picked, shown folded below the key photos."""
    if seed is not None:
        rows = spread(results, seed)
    else:
        rows = sorted(results, key=lambda r: memories_titles.variant(f"{r['user']}|{r['key']}", 1 << 30))
    rows = [(number, row) for number, row in enumerate(rows) if on_page(row, only)]
    photo_keys = {}
    for _number, row in rows:
        story_key = f"{row['user']}|{row['key']}"
        keys = recover_key_photos(row, captions)
        photo_keys.update({f"{story_key}|p{i}": key for i, key in enumerate(keys, start=1)})
    images = thumbnails(set(photo_keys.values()), 420)
    small = thumbnails({k for _number, row in rows for k in (picks or {}).get(f"{row['user']}|{row['key']}", ())}, 240) if picks else {}
    parts, stories = [], []
    for number, row in rows:
        story_key = f"{row['user']}|{row['key']}"
        captions = key_photos(row)
        versions = [v for v in (model_order(story_key) if truth_only else order(story_key)) if v == "template" or row.get(v)]
        labels = LABELS[:len(versions)]
        saved = answer_id(row, versions, [photo_keys.get(f"{story_key}|{ref}") for ref, _ in captions], truth_only)
        photos = []
        for ref, caption in captions:
            src = images.get(photo_keys.get(f"{story_key}|{ref}"), "")
            ask = "" if truth_only else f'<div class="row">{buttons(saved, "captions", ref, (("right", "全对"), ("wrong", "有错")))}</div>'
            photos.append(f'<div class="photo"><img loading="lazy" src="{src}" alt="{ref}"><div class="cap">{ref}：{html.escape(caption)}</div>'
                          f'{ask}</div>')
        blocks = []
        for label, version in zip(labels, versions, strict=True):
            title, subtitle, lines = version_text(row, version)
            items = "".join(f"<li>{html.escape(line)}</li>" for line in lines)
            blocks.append(f'<div class="version"><div class="t">{label}　{html.escape(title)}</div><div class="s">{html.escape(subtitle)}</div>'
                          f'{"<ul>" + items + "</ul>" if items else ""}'
                          f'<div class="row">{buttons(saved, "truth", label, (("true", "属实"), ("false", "有不实")))}</div>'
                          f'{why_block(saved, label)}</div>')
        best = "" if truth_only else buttons(saved, "best", "", [(label, f"最好：{label}") for label in labels] + [("same", "差不多")])
        total = photo_count(row)
        note = (f"本故事共 {total} 张照片，下面只展示交给模型的 {len(captions)} 张关键照片；"
                "标题里的张数指整个故事，不是这几张。") if total else ""
        extra = ""
        if facts:
            extra += "".join(['<div class="facts">', *(f"<div>{html.escape(line)}</div>" for line in card_facts(row)), "</div>"])
        if picks and picks.get(story_key):
            strip = "".join(f'<img loading="lazy" src="{small.get(k, "")}" alt="">' for k in picks[story_key])
            extra += (f'<details class="picks"><summary>展开这个故事的全部 {len(picks[story_key])} 张选片</summary>'
                      f'<div class="strip">{strip}</div></details>')
        dom = f"s{number}"
        if truth_only and stories and len(stories) % RULE_EVERY == 0:
            # v3: four of the first ten untrue, four of the other eighty; the rule again keeps the bar.
            parts.append(f'<div class="story again"><b>口径再看一遍（第 {len(stories) + 1} 个故事起）</b>：{TRUTH_RULE}</div>')
        parts.append(f'<div class="story" id="{dom}"><div class="kind">#{number + 1} · {KIND_NAMES.get(row["kind"], row["kind"])} · '
                     f'{html.escape(row["key"])}</div><div class="note">{note}</div>{extra}<div class="photos">{"".join(photos)}</div>'
                     f'<div class="titles">{"".join(blocks)}</div><div class="row">{best}</div></div>')
        stories.append({"key": story_key, "id": saved, "user": row["user"], "order": versions, "dom": dom, "best": not truth_only,
                        "refs": [] if truth_only else [ref for ref, _ in captions], "labels": list(labels)})
    os.makedirs(out, exist_ok=True)
    path = os.path.join(out, name)
    with open(path, "w", encoding="utf-8") as file:
        file.write(PAGE.format(body="\n".join(parts), stories_json=json.dumps(stories, ensure_ascii=False),
                               storage_key=storage_key, banner=banner, rule=TRUTH_RULE if truth_only else FULL_RULE,
                               download=("s5.json" if storage_key == "s5-judging" else f"{storage_key}.json")))
    return path, len(stories)


def score(results, judged):
    by_key = {f"{r['user']}|{r['key']}": r for r in results}
    caption_right = caption_total = 0
    truth = collections.defaultdict(lambda: [0, 0])  # version -> [true, judged], only titles shown as written
    why = collections.defaultdict(collections.Counter)  # version -> {reason: untrue titles giving it}
    notes = collections.defaultdict(list)  # version -> [{key, note}] of untrue titles
    best = collections.Counter()
    for story in judged:
        answers = story.get("answers") or {}
        row = by_key.get(story["key"])
        if row is None:
            continue
        for value in (answers.get("captions") or {}).values():
            caption_total += 1
            caption_right += value == "right"
        for label, version in zip(LABELS[:len(story["order"])], story["order"], strict=True):
            value = (answers.get("truth") or {}).get(label)
            if value is None:
                continue
            source = "template" if version == "template" else row[version]["source"]
            truth[f"{version}:{source}"][1] += 1
            truth[f"{version}:{source}"][0] += value == "true"
            if value == "false":
                why[f"{version}:{source}"].update((answers.get("why") or {}).get(label) or ["unexplained"])
                note = ((answers.get("notes") or {}).get(label) or "").strip()
                if note:
                    notes[f"{version}:{source}"].append({"key": story["key"], "note": note})
        choice = answers.get("best")
        if choice:
            best["差不多" if choice == "same" else story["order"][LABELS.index(choice)]] += 1
    return {
        "captions": {"right": caption_right, "judged": caption_total,
                     "lower": wilson_lower(caption_right, caption_total) if caption_total else None,
                     "passes": caption_total > 0 and wilson_lower(caption_right, caption_total) >= memories_calibrate.MIN_LOWER},
        "truth": {name: {"true": t, "judged": n, "lower": wilson_lower(t, n) if n else None} for name, (t, n) in sorted(truth.items())},
        # Why the untrue ones were untrue: reasons as REASONS names them, "unexplained"
        # for one judged before the page asked (or with a note alone).
        "why": {name: dict(sorted(counts.items())) for name, counts in sorted(why.items())},
        "notes": dict(sorted(notes.items())),
        "best": dict(best),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="command", required=True)
    page = sub.add_parser("page")
    page.add_argument("--results", required=True)
    page.add_argument("--captions", default=os.path.join(datasets.ROOT, "runs", "memories", "stage5-captions.json"))
    page.add_argument("--out", default=os.path.join(datasets.ROOT, "labels", "s5"))
    page.add_argument("--only", help="a file of story keys (user|key), one per line: a page of just those")
    page.add_argument("--name", default="stage5.html")
    page.add_argument("--storage-key", default="s5-judging")
    page.add_argument("--banner", default="", help="a line shown above the page's header (HTML)")
    page.add_argument("--truth-only", action="store_true", help="only 属实 for the model versions, under the user's definition")
    page.add_argument("--seed", help="shuffle with this seed, the kinds spread evenly, so judging can stop anywhere")
    page.add_argument("--facts", action="store_true", help="show each card's facts (dates, days, destinations, 到访)")
    page.add_argument("--picks", help="the stories file (memories_pipeline JSON): every picked photo, folded")
    page.add_argument("--blocked", help="S7's list: refuse to build a page that would show any photo on it")
    sc = sub.add_parser("score")
    sc.add_argument("--results", required=True)
    sc.add_argument("--judged", required=True)
    sc.add_argument("--recheck", help="a later export whose answered stories replace the --judged ones")
    sc.add_argument("--report", default=os.path.join(datasets.ROOT, "runs", "memories", "stage5-judged.json"))
    args = parser.parse_args()
    with open(args.results, encoding="utf-8") as file:
        results = json.load(file)["stories"]
    if args.command == "page":
        with open(args.captions, encoding="utf-8") as file:
            captions = json.load(file)
        only = None
        if args.only:
            with open(args.only, encoding="utf-8") as file:
                only = {line.strip() for line in file if line.strip()}
        picks = None
        if args.picks:
            with open(args.picks, encoding="utf-8") as file:
                picks = {f"{s['user']}|{s['key']}": list(dict.fromkeys([s["cover"], *s["picks"]])) for s in json.load(file)}
        if args.blocked:
            import csv
            with open(args.blocked, encoding="utf-8", newline="") as file:
                blocked = {row["key"] for row in csv.DictReader(file)}
            shown = page_photos(results, captions, picks, only)  # older rows' keys recovered as the page will
            if shown & blocked:
                raise SystemExit(f"{len(shown & blocked)} photos on S7's list would be shown: {sorted(shown & blocked)[:5]}")
            print(f"S7 check: none of the {len(shown)} photos on the page is on the list of {len(blocked)}")
        path, count = write_page(results, captions, args.out, only, args.storage_key, args.name, args.banner,
                                 args.truth_only, args.seed, args.facts, picks)
        print(f"{count} stories -> {path}")
        return
    with open(args.judged, encoding="utf-8") as file:
        judged = json.load(file)["stories"]
    if args.recheck:
        with open(args.recheck, encoding="utf-8") as file:
            again = {s["key"]: s for s in json.load(file)["stories"] if s.get("answers")}
        judged = [again.get(s["key"], s) for s in judged]
    result = score(results, judged)
    memories_calibrate.write_report(args.report, "stage5-judged",
                                    {"results": args.results, "judged": args.judged, "recheck": args.recheck}, result)
    print(json.dumps(result, ensure_ascii=False, indent=1))


if __name__ == "__main__":
    main()
