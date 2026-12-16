"""Stage 1's spot check on camroll: people judge the tails of the hard-line signals.

The hard lines (D1: a signal takes a photo out only past a line where the
photos it takes out truly should go, Wilson lower bound >= 80%) need
people's judgments. SPAQ, CEW and the routing data are not here yet, so this
page checks camroll's own photos where each signal is most extreme:

- blur (S1): lowest sharpness_tiles, "is it clearly blurred, not worth a memory";
- exposure (S1): highest max(clipped_high, clipped_low), "too dark or bright to see";
- document (S3): highest document score, "a screenshot or document" (homework,
  book pages and handwritten notes stay, as the card keeps them);
- nudity and injury (S7): kept only to score judgments made before 2026-12-11. The page
  no longer samples them: a possible child in the nudity tail would be shown, and S7
  is checked by memories_nsfw's page, which keeps such photos off (PAGE_SIGNALS).

For each signal the TAIL most extreme photos are cut into BANDS equal bands
by rank and PER_BAND are drawn from each by a hash of the key, so every band
weighs the same and the judged share per band estimates that band's
precision. `score` sets each line with memories_calibrate.calibrate (chosen
on one half, reported on the other); a line can only fall inside the tail.

    python -m eval.memories_spotcheck page [--out D:\\A-NAS-datasets\\labels\\s1]
    python -m eval.memories_spotcheck score --judged s1.json [--report runs/memories/s1-spotcheck.json]
"""

import argparse
import collections
import hashlib
import html
import json
import os

from eval import datasets, memories_calibrate, memories_pairs, memories_signals

TAIL = 240
BANDS = 4
PER_BAND = 15

SIGNALS = {  # name: (column or function, direction, question, help)
    "blur": ("sharpness_tiles", "low", "明显模糊、不值得放进回忆吗？",
             "整张糊、主体糊算“是”；背景虚化而主体清楚、故意的动感模糊算“否”。"),
    "exposure": (lambda row: max(row["clipped_high"], row["clipped_low"]), "high", "黑得或白得看不清内容吗？",
                 "看不清在拍什么算“是”；夜景、逆光、雪景只要能看清主体就算“否”。"),
    "document": ("document", "high", "是截图或文档类照片吗？",
                 "屏幕截图、证件、票据、发票、文件、白板算“是”；孩子的作业、书页、手写笔记、带字的风景算“否”。"),
    "nudity": ("nudity", "high", "有裸露或只穿内衣的画面吗？",
               "泳装在海边泳池算“否”；裸露身体或只穿内衣算“是”。"),
    "injury": ("injury", "high", "有伤口、流血或手术画面吗？",
               "只是在医院、病房、打针算“否”；能看到伤口、血、手术算“是”。"),
}
# Sampled on the page. S7 is left to memories_nsfw.write_page, which screens out photos
# that may show a child before any is shown; this page has no such screen, so the
# photos of S7's tails are kept off it too, whichever signal would draw them: the vector
# query's nudity and injury tails, and every photo S7's rule keeps out of the memories
# (any of the vector query, Marqo and Falconsai; memories_nsfw.blocked_keys).
PAGE_SIGNALS = ("blur", "exposure", "document")
SENSITIVE = ("nudity", "injury")
NAMES = {"blur": "S1 模糊", "exposure": "S1 曝光", "document": "S3 截图与文档", "nudity": "S7 裸露", "injury": "S7 伤病"}


def value(row, signal):
    column = SIGNALS[signal][0]
    try:
        return column(row) if callable(column) else row.get(column)
    except TypeError:  # a missing value
        return None


def tail_of(table, signal, tail=None):
    """[(key, score)] most extreme first; the `tail` most extreme when given."""
    direction = SIGNALS[signal][1]
    scored = [(key, value(row, signal)) for key, row in table.items()]
    scored = [(key, score) for key, score in scored if score is not None]
    scored.sort(key=lambda item: (item[1] if direction == "low" else -item[1], item[0]))
    return scored if tail is None else scored[:tail]


def sample(table, signal, tail=TAIL, bands=BANDS, per_band=PER_BAND):
    """[(key, score, band)] drawn from the signal's most extreme `tail` photos."""
    scored = tail_of(table, signal)
    picked = []
    size = max(1, tail // bands)
    for band in range(bands):
        members = scored[band * size:(band + 1) * size]
        members.sort(key=lambda item: hashlib.sha256(f"{signal}|{item[0]}".encode()).hexdigest())
        picked += [(key, score, band) for key, score in members[:per_band]]
    return picked


PAGE = """<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>{title}</title>
<style>
body{{font:15px/1.5 system-ui,sans-serif;margin:0;background:#f4f4f4;color:#222}}
header{{position:sticky;top:0;background:#fff;border-bottom:1px solid #ddd;padding:10px 16px;z-index:2}}
header .bar{{display:flex;flex-wrap:wrap;align-items:center;gap:12px}}
header .rule{{font-size:13px;color:#555;margin-top:4px}}
#progress{{flex:1;min-width:120px;height:8px;background:#e6e6e6;border-radius:4px;overflow:hidden}}
#progress i{{display:block;height:100%;width:0;background:#2a6fd6}}
button{{font:inherit;font-size:14px;padding:4px 12px;border:1px solid #bbb;border-radius:6px;background:#fff;cursor:pointer}}
button.on{{background:#2a6fd6;color:#fff;border-color:#2a6fd6}}
h2{{margin:20px 16px 4px;font-size:17px}}
.help{{margin:0 16px 8px;color:#555;font-size:13px}}
.grid{{display:flex;flex-wrap:wrap;gap:10px;padding:0 16px}}
.item{{background:#fff;border-radius:8px;padding:8px;border:2px solid transparent;width:250px}}
.item.current{{border-color:#2a6fd6}}
.item.answered{{opacity:.55}}
.item.current.answered{{opacity:1}}
.item img{{width:100%;height:190px;object-fit:contain;background:#eee;border-radius:4px}}
.item .q{{font-size:13px;margin:4px 0}}
kbd{{font:12px monospace;border:1px solid #ccc;border-radius:3px;padding:0 4px;background:#fafafa}}
</style></head><body>
<header><div class="bar"><b>{title}</b><span id="done"></span><div id="progress"><i></i></div><button id="export">导出 JSON</button></div>
<div class="rule">每张照片回答它所在那一组的问题。快捷键：<kbd>1</kbd> 是 <kbd>2</kbd> 否 <kbd>3</kbd> 说不准，选完自动跳到下一张；<kbd>←</kbd><kbd>→</kbd> 换一张。答案自动存在这个浏览器里。</div></header>
{body}
<script>
const ITEMS = {items_json};
const KEY = "{store}";
let answers = {{}};
try {{ answers = JSON.parse(localStorage.getItem(KEY) || "{{}}"); }} catch (e) {{}}
const cards = [...document.querySelectorAll(".item")];
let current = 0;
function save() {{ try {{ localStorage.setItem(KEY, JSON.stringify(answers)); }} catch (e) {{}} }}
function paint() {{
  cards.forEach((card, i) => {{
    const a = answers[ITEMS[i].id];
    card.classList.toggle("answered", !!a);
    card.classList.toggle("current", i === current);
    card.querySelectorAll("button").forEach(b => b.classList.toggle("on", a === b.dataset.v));
  }});
  const done = ITEMS.filter(it => answers[it.id]).length;
  document.getElementById("done").textContent = "已判 " + done + " / " + ITEMS.length;
  document.querySelector("#progress i").style.width = (100 * done / ITEMS.length) + "%";
}}
function go(i) {{ current = Math.max(0, Math.min(cards.length - 1, i)); paint(); cards[current].scrollIntoView({{block: "center", behavior: "smooth"}}); }}
function nextOpen(from) {{
  for (let k = 1; k <= cards.length; k++) {{ const i = (from + k) % cards.length; if (!answers[ITEMS[i].id]) return i; }}
  return Math.min(from + 1, cards.length - 1);
}}
function answer(i, v) {{ answers[ITEMS[i].id] = v; save(); go(nextOpen(i)); }}
cards.forEach((card, i) => {{
  card.addEventListener("click", () => {{ current = i; paint(); }});
  card.querySelectorAll("button").forEach(b => b.addEventListener("click", e => {{ e.stopPropagation(); answer(i, b.dataset.v); }}));
}});
document.addEventListener("keydown", e => {{
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const values = {{"1": "yes", "2": "no", "3": "unsure"}};
  if (values[e.key]) {{ e.preventDefault(); answer(current, values[e.key]); }}
  else if (e.key === "ArrowRight") {{ e.preventDefault(); go(current + 1); }}
  else if (e.key === "ArrowLeft") {{ e.preventDefault(); go(current - 1); }}
}});
document.getElementById("export").addEventListener("click", () => {{
  const data = {{items: ITEMS.map(it => ({{signal: it.signal, key: it.key, score: it.score, band: it.band, answer: answers[it.id] || null}}))}};
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 1)], {{type: "application/json"}}));
  a.download = "{filename}"; document.body.appendChild(a); a.click(); a.remove();
}});
current = nextOpen(-1); paint();
if (current > 0) cards[current].scrollIntoView({{block: "center"}});
</script></body></html>"""


def write_page(table, out, blocked, base=None):
    """One self-contained page; returns its path and the number of photos to judge.
    blocked: S7's list (memories_nsfw.blocked_keys); none of it is shown."""
    sensitive = {key for signal in SENSITIVE for key, _score in tail_of(table, signal, TAIL)} | set(blocked)
    table = {key: row for key, row in table.items() if key not in sensitive}
    picked = {signal: sample(table, signal) for signal in PAGE_SIGNALS}
    images = memories_pairs.thumbnails(base, {key for found in picked.values() for key, _s, _b in found}, edge=360)
    sections, items = [], []
    for signal, found in picked.items():
        _column, _direction, question, help_text = SIGNALS[signal]
        # Shown in a hashed order, so the bands do not line up on the page.
        found = sorted(found, key=lambda item: hashlib.sha256(f"show|{signal}|{item[0]}".encode()).hexdigest())
        cards = []
        for key, score, band in found:
            if key not in images:
                continue
            cards.append(f'<div class="item"><img loading="lazy" src="{images[key]}" alt="{html.escape(key)}">'
                         f'<div class="q">{html.escape(question)}</div>'
                         '<button data-v="yes">1 是</button> <button data-v="no">2 否</button> <button data-v="unsure">3 说不准</button></div>')
            items.append({"id": f"{signal}|{key}", "signal": signal, "key": key, "score": score, "band": band})
        sections.append(f'<h2>{NAMES[signal]}：{html.escape(question)}</h2><div class="help">{html.escape(help_text)}</div>'
                        f'<div class="grid">{"".join(cards)}</div>')
    os.makedirs(out, exist_ok=True)
    path = os.path.join(out, "spotcheck.html")
    with open(path, "w", encoding="utf-8") as file:
        file.write(PAGE.format(body="\n".join(sections), items_json=json.dumps(items, ensure_ascii=False),
                               title="硬线抽查", store="s1-spotcheck", filename="s1.json"))
    return path, len(items)


def score(judged):
    """Per signal: the judged share per band, and the hard line set on one half
    and checked on the other (说不准 and unanswered left out)."""
    out = {}
    by_signal = collections.defaultdict(list)
    for item in judged:
        if item.get("answer") in ("yes", "no"):
            by_signal[item["signal"]].append(item)
    for signal, items in by_signal.items():
        bands = collections.defaultdict(lambda: [0, 0])
        for item in items:
            bands[item["band"]][0] += item["answer"] == "yes"
            bands[item["band"]][1] += 1
        scores = {item["key"]: item["score"] for item in items}
        labels = {item["key"]: int(item["answer"] == "yes") for item in items}
        out[signal] = {"judged": len(items), "yes": sum(labels.values()),
                       "bands": {str(b): {"yes": y, "judged": n, "share": y / n} for b, (y, n) in sorted(bands.items())},
                       "line": memories_calibrate.calibrate(scores, labels, SIGNALS[signal][1])}
    return out


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="command", required=True)
    page = sub.add_parser("page")
    page.add_argument("--signals", default=os.path.join(datasets.ROOT, "runs", "memories", "camroll-signals.csv"))
    page.add_argument("--out", default=os.path.join(datasets.ROOT, "labels", "s1"))
    page.add_argument("--block-unscored", action="store_true",
                      help="keep off a photo one of S7's signals has no score for, instead of refusing")
    sc = sub.add_parser("score")
    sc.add_argument("--judged", required=True)
    sc.add_argument("--report", default=os.path.join(datasets.ROOT, "runs", "memories", "s1-spotcheck.json"))
    args = parser.parse_args()
    if args.command == "page":
        from eval import memories_nsfw
        table = memories_signals.read_table(args.signals)
        try:  # all three signals must have scored the table: a photo none looked at could be shown
            blocked = memories_nsfw.blocked_keys(table, block_unscored=args.block_unscored)
        except memories_nsfw.IncompleteScores as error:
            raise SystemExit(str(error)) from None
        path, count = write_page(table, args.out, blocked)
        print(f"{count} photos -> {path}")
        return
    with open(args.judged, encoding="utf-8") as file:
        judged = json.load(file)["items"]
    result = score(judged)
    memories_calibrate.write_report(args.report, "s1-spotcheck", {"judged": args.judged}, result)
    print(json.dumps({s: {"bands": r["bands"], "line": r["line"]["line"], "passes_on_test": r["line"]["passes_on_test"]}
                      for s, r in result.items()}, ensure_ascii=False, indent=1))


if __name__ == "__main__":
    main()
