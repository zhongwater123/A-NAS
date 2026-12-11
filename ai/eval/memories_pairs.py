"""S2's judged pairs: the labelling page and the scan of W and tau (development only).

Stage 2 of the offline experiment. Photo Triage and California-ND are gone,
so people judge pairs of neighbouring photos on camroll's real streams:
consecutive photos of one user at most PAIR_WINDOW apart, sampled evenly
across cosine bins (memories_signals.sample_pairs) so that the judging covers
every threshold the scan tries. The page shows each pair side by side; people
answer 同一瞬间 (one of the two is enough), 不同, or 说不准. It saves in the
browser and exports JSON; nothing leaves the machine. The images are the
thumbnails written into the page itself, read from camroll's archives,
so the one file opens in any browser.

The scan then sets S2's window W and cosine tau as the decided gate says:
among the pairs S2 would merge, the share people called the same moment has a
one-sided 95% Wilson lower bound of at least 80%; of the settings that pass,
the one that merges the most same-moment pairs wins.

    python -m eval.memories_pairs page --model-dir <cache/<model ID>-e512> --out D:\\A-NAS-datasets\\labels\\s2
    python -m eval.memories_pairs score --judged s2.json [--report runs/memories/s2-scan.json]
"""

import argparse
import base64
import bisect
import collections
import hashlib
import html
import io
import json
import os
from datetime import timedelta

from PIL import Image, ImageOps

from eval import datasets, memories_calibrate, memories_data, memories_signals
from eval.memories_types import wilson_lower

PER_BIN = 50
WINDOWS = (2, 5, 10, 20, 30)  # seconds
# Pairs further apart than the widest W are never merged: judging them adds nothing.
PAIR_WINDOW = timedelta(seconds=max(WINDOWS))
COSINES = (0.86, 0.88, 0.90, 0.92, 0.94, 0.96, 0.97)
THUMB_EDGE = 480  # long edge of the thumbnails written into the page
THUMB_QUALITY = 80


def thumbnails(base, keys, edge=THUMB_EDGE):
    """{key: data URI of a JPEG thumbnail} read from camroll's archives, so the
    page is one self-contained file that opens anywhere; keys without an
    image get none."""
    found = {}
    by_user = collections.defaultdict(list)
    for key in keys:
        user, photo_id = memories_data.split_key(key)
        by_user[user].append((key, photo_id))
    for user, members in sorted(by_user.items()):
        with memories_data.Archive(user, base) as archive:
            for key, photo_id in members:
                if photo_id not in archive.names:
                    continue
                with Image.open(io.BytesIO(archive.read(photo_id))) as opened:
                    image = ImageOps.exif_transpose(opened).convert("RGB")
                image.thumbnail((edge, edge), Image.Resampling.LANCZOS)
                out = io.BytesIO()
                image.save(out, format="JPEG", quality=THUMB_QUALITY)
                found[key] = "data:image/jpeg;base64," + base64.b64encode(out.getvalue()).decode("ascii")
    return found


def candidate_pairs(model_dir, base=None, per_bin=PER_BIN):
    """Sampled neighbour pairs [(key_a, key_b, cosine, seconds apart)]. Photos
    without an image have no vector, so neighbour_pairs already leaves them out."""
    photos = memories_data.photos(base, memories_data.cached_vectors(model_dir, "camroll"))
    times = {photo.key: photo.taken_at for photo in photos}
    pairs = memories_signals.sample_pairs(memories_signals.neighbour_pairs(photos, PAIR_WINDOW), per_bin)
    return [(a, b, cosine, (times[b] - times[a]).total_seconds()) for a, b, cosine in pairs]


PAGE = """<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>连拍对标注</title>
<style>
body{{font:15px/1.5 system-ui,sans-serif;margin:0;background:#f4f4f4;color:#222}}
header{{position:sticky;top:0;background:#fff;border-bottom:1px solid #ddd;padding:10px 16px;z-index:2}}
header .bar{{display:flex;flex-wrap:wrap;align-items:center;gap:12px}}
header .rule{{font-size:13px;color:#555;margin-top:4px}}
#progress{{flex:1;min-width:120px;height:8px;background:#e6e6e6;border-radius:4px;overflow:hidden}}
#progress i{{display:block;height:100%;width:0;background:#2a6fd6}}
button{{font:inherit;padding:6px 14px;border:1px solid #bbb;border-radius:6px;background:#fff;cursor:pointer}}
button:hover{{border-color:#2a6fd6}}
.pair{{background:#fff;margin:12px 16px;padding:12px;border-radius:8px;border:2px solid transparent}}
.pair.current{{border-color:#2a6fd6}}
.pair.answered{{opacity:.55}}
.pair.current.answered{{opacity:1}}
.photos{{display:flex;gap:10px}}
.photos img{{flex:1;min-width:0;width:50%;max-height:46vh;object-fit:contain;background:#eee;border-radius:4px}}
.row{{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-top:8px}}
.meta{{color:#666;font-size:13px;margin-right:auto}}
.choice button.on{{background:#2a6fd6;color:#fff;border-color:#2a6fd6}}
kbd{{font:12px monospace;border:1px solid #ccc;border-radius:3px;padding:0 4px;background:#fafafa}}
</style></head><body>
<header><div class="bar"><b>连拍对标注</b><span id="done"></span><div id="progress"><i></i></div>
<button id="next">下一对未判的</button><button id="export">导出 JSON</button></div>
<div class="rule">两张拍的是同一个瞬间（连拍、重拍、只差眨眼或角度，回忆里留一张就够）选“同一瞬间”；动作、表情、人或场景变了选“不同”；拿不准选“说不准”。
快捷键：<kbd>1</kbd> 同一瞬间 <kbd>2</kbd> 不同 <kbd>3</kbd> 说不准，选完自动跳到下一对；<kbd>↑</kbd><kbd>↓</kbd> 换一对。答案自动存在这个浏览器里。</div>
</header>
{body}
<script>
const PAIRS = {pairs_json};
const KEY = "s2-labels";
let answers = {{}};
try {{ answers = JSON.parse(localStorage.getItem(KEY) || "{{}}"); }} catch (e) {{}}
const cards = [...document.querySelectorAll(".pair")];
let current = 0;
const keyOf = i => PAIRS[i][0] + "|" + PAIRS[i][1];
function save() {{ try {{ localStorage.setItem(KEY, JSON.stringify(answers)); }} catch (e) {{}} }}
function paint() {{
  cards.forEach((card, i) => {{
    const answer = answers[keyOf(i)];
    card.classList.toggle("answered", !!answer);
    card.classList.toggle("current", i === current);
    card.querySelectorAll(".choice button").forEach(b => b.classList.toggle("on", answer === b.dataset.v));
  }});
  const done = PAIRS.filter((p, i) => answers[keyOf(i)]).length;
  document.getElementById("done").textContent = "已判 " + done + " / " + PAIRS.length;
  document.querySelector("#progress i").style.width = (100 * done / PAIRS.length) + "%";
}}
function go(i) {{
  current = Math.max(0, Math.min(cards.length - 1, i));
  paint();
  cards[current].scrollIntoView({{block: "center", behavior: "smooth"}});
}}
function nextOpen(from) {{
  for (let k = 1; k <= cards.length; k++) {{
    const i = (from + k) % cards.length;
    if (!answers[keyOf(i)]) return i;
  }}
  return Math.min(from + 1, cards.length - 1);
}}
function answer(i, value) {{ answers[keyOf(i)] = value; save(); go(nextOpen(i)); }}
cards.forEach((card, i) => {{
  card.addEventListener("click", () => {{ current = i; paint(); }});
  card.querySelectorAll(".choice button").forEach(b => b.addEventListener("click", e => {{ e.stopPropagation(); answer(i, b.dataset.v); }}));
}});
document.addEventListener("keydown", e => {{
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const values = {{"1": "same", "2": "different", "3": "unsure"}};
  if (values[e.key]) {{ e.preventDefault(); answer(current, values[e.key]); }}
  else if (e.key === "ArrowDown" || e.key === "j") {{ e.preventDefault(); go(current + 1); }}
  else if (e.key === "ArrowUp" || e.key === "k") {{ e.preventDefault(); go(current - 1); }}
}});
document.getElementById("next").addEventListener("click", () => go(nextOpen(current - 1 < 0 ? cards.length - 1 : current - 1)));
document.getElementById("export").addEventListener("click", () => {{
  const data = {{pairs: PAIRS.map((p, i) => ({{key_a: p[0], key_b: p[1], cosine: p[2], seconds: p[3], answer: answers[keyOf(i)] || null}}))}};
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 1)], {{type: "application/json"}}));
  a.download = "s2.json"; document.body.appendChild(a); a.click(); a.remove();
}});
current = nextOpen(-1); paint();
if (current > 0) cards[current].scrollIntoView({{block: "center"}});
</script></body></html>"""

ANSWERS = (("same", "1 同一瞬间"), ("different", "2 不同"), ("unsure", "3 说不准"))


def write_page(pairs, out, base=None):
    """One self-contained page with every pair whose two images exist, in an
    order (by a hash of the keys) that hides the cosine bins."""
    images = thumbnails(base, {key for pair in pairs for key in pair[:2]})
    shown = sorted((p for p in pairs if p[0] in images and p[1] in images),
                   key=lambda p: hashlib.sha256(f"{p[0]}|{p[1]}".encode()).hexdigest())
    parts = []
    for i, (a, b, _cosine, seconds) in enumerate(shown):
        photos = "".join(f'<img loading="lazy" src="{images[key]}" alt="{html.escape(key)}">' for key in (a, b))
        buttons = "".join(f'<button data-v="{value}">{text}</button>' for value, text in ANSWERS)
        parts.append(f'<div class="pair"><div class="photos">{photos}</div><div class="row">'
                     f'<span class="meta">#{i + 1} · 相隔 {seconds:.0f} 秒</span><span class="choice">{buttons}</span></div></div>')
    os.makedirs(out, exist_ok=True)
    path = os.path.join(out, "pairs.html")
    with open(path, "w", encoding="utf-8") as file:
        file.write(PAGE.format(body=chr(10).join(parts), pairs_json=json.dumps(shown, ensure_ascii=False)))
    return path, len(shown)


BIN_EDGES = (0.0, 0.8, 0.86, 0.9, 0.94, 0.97, 1.01)  # memories_signals.sample_pairs' default


def bin_of(cosine, edges=BIN_EDGES):
    return max(0, min(bisect.bisect_right(edges, cosine) - 1, len(edges) - 2))


def bin_weights(judged, population, edges=BIN_EDGES):
    """Each judged pair's weight: the candidate pairs in its cosine bin over the
    pairs judged from it. The page samples the same number from every bin, so
    without weights the rare high-cosine bins would count as much as the
    common low ones."""
    in_population = collections.Counter(bin_of(cosine, edges) for cosine in population)
    sampled = collections.Counter(bin_of(p["cosine"], edges) for p in judged)
    return [in_population[bin_of(p["cosine"], edges)] / sampled[bin_of(p["cosine"], edges)] for p in judged]


def measure(decided, window, cosine, same_total):
    """Merged pairs at (W, tau), weighted: precision, its Wilson lower bound
    over the effective sample size (Kish), and recall of same-moment pairs."""
    merged = [(p, w) for p, w in decided if p["seconds"] <= window and p["cosine"] >= cosine]
    weight = sum(w for _p, w in merged)
    right = sum(w for p, w in merged if p["answer"] == "same")
    effective = weight * weight / sum(w * w for _p, w in merged) if merged else 0.0
    precision = right / weight if merged else None
    return {"window": window, "cosine": cosine, "merged": len(merged),
            "same": sum(p["answer"] == "same" for p, _w in merged),
            "precision": precision, "effective": effective,
            "lower": wilson_lower(precision * effective, effective) if merged else None,
            "recall": right / same_total if same_total else None}


def scan(judged, weights=None, windows=WINDOWS, cosines=COSINES, min_lower=memories_calibrate.MIN_LOWER):
    """Every (W, tau) on the judged pairs (weighted by bin_weights when given):
    pairs merged, the share judged the same moment with its Wilson lower bound,
    and recall; plus the chosen setting, the one that merges the most
    same-moment pairs among those that clear the gate over at least
    MIN_FLAGGED pairs (ties: the shorter window, the higher cosine). Pairs
    answered 说不准 or not at all are left out."""
    weights = weights or [1.0] * len(judged)
    decided = [(p, w) for p, w in zip(judged, weights, strict=True) if p.get("answer") in ("same", "different")]
    same_total = sum(w for p, w in decided if p["answer"] == "same")
    grid = [measure(decided, window, cosine, same_total) for window in windows for cosine in cosines]
    passing = [g for g in grid if g["merged"] >= memories_calibrate.MIN_FLAGGED and g["lower"] >= min_lower]
    best = max(passing, key=lambda g: (g["recall"], -g["window"], g["cosine"])) if passing else None
    return {"decided": len(decided), "same": sum(p["answer"] == "same" for p, _w in decided), "grid": grid, "chosen": best}


def calibrate(judged, weights=None, **params):
    """The setting chosen on the calibration half (memories_calibrate.half of
    "key_a|key_b"), then measured on the test half and on all pairs."""
    weights = weights or [1.0] * len(judged)
    halves = {"calibration": ([], []), "test": ([], [])}
    for pair, weight in zip(judged, weights, strict=True):
        part = halves[memories_calibrate.half(f"{pair['key_a']}|{pair['key_b']}")]
        part[0].append(pair)
        part[1].append(weight)
    chosen = scan(*halves["calibration"], **params)
    result = {"calibration": chosen, "chosen": chosen["chosen"], "test": None, "all": scan(judged, weights, **params)}
    if chosen["chosen"] is not None:
        window, cosine = chosen["chosen"]["window"], chosen["chosen"]["cosine"]
        test = scan(*halves["test"], windows=(window,), cosines=(cosine,))
        result["test"] = test["grid"][0]
        result["test"]["passes"] = (test["grid"][0]["merged"] >= memories_calibrate.MIN_FLAGGED
                                    and test["grid"][0]["lower"] >= params.get("min_lower", memories_calibrate.MIN_LOWER))
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="command", required=True)
    page = sub.add_parser("page")
    page.add_argument("--model-dir", required=True)
    page.add_argument("--out", default=os.path.join(datasets.ROOT, "labels", "s2"))
    page.add_argument("--per-bin", type=int, default=PER_BIN)
    score = sub.add_parser("score")
    score.add_argument("--judged", required=True)
    score.add_argument("--model-dir", required=True, help="to count the candidate pairs in each cosine bin")
    score.add_argument("--report", default=os.path.join(datasets.ROOT, "runs", "memories", "s2-scan.json"))
    args = parser.parse_args()
    if args.command == "page":
        pairs = candidate_pairs(args.model_dir, per_bin=args.per_bin)
        path, shown = write_page(pairs, args.out)
        print(f"{shown} of {len(pairs)} sampled pairs -> {path}")
        return
    with open(args.judged, encoding="utf-8") as file:
        judged = json.load(file)["pairs"]
    photos = memories_data.photos(None, memories_data.cached_vectors(args.model_dir, "camroll"))
    population = [cosine for _a, _b, cosine in memories_signals.neighbour_pairs(photos, PAIR_WINDOW)]
    result = calibrate(judged, bin_weights(judged, population))
    result["population"] = len(population)
    memories_calibrate.write_report(args.report, "s2-scan", {"judged": args.judged, "model_dir": args.model_dir}, result)
    print(json.dumps({"chosen": result["chosen"], "test": result["test"]}, ensure_ascii=False, indent=1))


if __name__ == "__main__":
    main()
