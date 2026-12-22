"""Labelling pages for the album-memories experiment (development only).

Stage 2 needs event boundaries marked by people on camroll's real photo
streams (no public data set has them). This writes one self-contained HTML
page per user: the photos in capture order, and between two photos taken on
the same day at least MIN_GAP apart, a switch "这里开始新的一件事". Gaps that
cross the 04:00 day boundary are events by R1's definition and are shown
already set and locked, so people only judge gaps within a day. The page
saves to the browser as it goes and exports a JSON file; nothing leaves the
machine.

    python -m eval.memories_label r1 --out D:\\A-NAS-datasets\\labels\\r1 [--users U1,U2]

The JSON lists, by index in capture order, every candidate gap and the ones
marked as a new event; memories_recall.boundary_scores scores R1's cuts
against it, counting only candidate gaps (a gap under MIN_GAP is never a cut).
"""

import argparse
import html
import json
import os
import pathlib
import urllib.parse
from datetime import timedelta

from eval import datasets, memories_recall

MIN_GAP = timedelta(minutes=20)
CAMROLL = "camroll-yfcc20"


def read_stream(root, user):
    """[(image file name, capture time)] of one camroll user, oldest first, only photos whose
    image file exists and whose capture time could be read."""
    from datetime import datetime
    rows = []
    folder = os.path.join(root, CAMROLL, user)
    with open(os.path.join(folder, "metadata.csv"), encoding="utf-8") as file:
        next(file)
        for line in file:
            name, _, when = line.strip().partition(",")
            if not when or when.startswith("0000"):
                continue
            try:
                taken = datetime.strptime(when.split(".")[0], "%Y-%m-%d %H:%M:%S")
            except ValueError:
                continue
            # Keep the file name: 25 of camroll's photos are PNG, not JPEG.
            if os.path.exists(os.path.join(folder, "images", name)):
                rows.append((name, taken))
    return sorted(rows, key=lambda r: (r[1], r[0]))


def candidates(times):
    """Indexes i (gap between i-1 and i) that the page asks about, and which of
    them cross a story day (locked as new events)."""
    asked, locked = [], []
    for i in range(1, len(times)):
        if times[i] - times[i - 1] >= MIN_GAP:
            asked.append(i)
            if memories_recall.story_day(times[i]) != memories_recall.story_day(times[i - 1]):
                locked.append(i)
    return asked, locked


def gap_text(delta):
    minutes = int(delta.total_seconds() // 60)
    days, minutes = divmod(minutes, 1440)
    hours, minutes = divmod(minutes, 60)
    parts = [f"{days} 天"] if days else []
    parts += [f"{hours} 小时"] if hours else []
    parts += [f"{minutes} 分"] if minutes and not days else []
    return "".join(parts) or "不到 1 分"


PAGE = """<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>事件边界标注 · {user}</title>
<style>
body{{font:14px/1.5 system-ui,sans-serif;margin:0;background:#fafafa;color:#222}}
header{{position:sticky;top:0;background:#fff;border-bottom:1px solid #ddd;padding:10px 16px;z-index:2}}
.day{{padding:8px 16px;font-weight:600;color:#555;border-top:1px solid #eee;margin-top:6px}}
.strip{{display:flex;flex-wrap:wrap;align-items:center;gap:4px;padding:0 16px}}
img{{height:96px;border-radius:4px;background:#ddd}}
.gap{{display:inline-flex;flex-direction:column;align-items:center;justify-content:center;height:96px;padding:0 8px;border:1px dashed #bbb;border-radius:6px;font-size:12px;color:#666;cursor:pointer;user-select:none}}
.gap.on{{background:#e7f1fb;border:2px solid #2a6fd6;color:#123}}
.gap.locked{{cursor:default;opacity:.6}}
button{{font:inherit;padding:4px 10px}}
</style></head><body>
<header><b>事件边界标注 · {user}</b> · {count} 张，{asked} 处要判断（另有 {locked} 处跨天已自动算作新事件）<br>
规则：同一天里，两张照片之间如果已经换了一件事（离开了一个地方、活动结束、换了一拨人），点中间的虚线框，变蓝表示“这里开始新的一件事”。一天之内的一次出游、一次聚会算一件事。拿不准就不点。
<span id="done"></span> <button id="export">导出 JSON</button></header>
{body}
<script>
const USER = {user_json}, ASKED = {asked_json}, LOCKED = new Set({locked_json});
const KEY = "r1-labels-" + USER;
let marked = new Set(JSON.parse(localStorage.getItem(KEY) || "[]"));
function paint() {{
  document.querySelectorAll(".gap").forEach(el => {{
    const i = +el.dataset.i; el.classList.toggle("on", LOCKED.has(i) || marked.has(i));
  }});
  document.getElementById("done").textContent = "已标新事件 " + (marked.size + LOCKED.size) + " 处";
}}
document.querySelectorAll(".gap").forEach(el => el.addEventListener("click", () => {{
  const i = +el.dataset.i; if (LOCKED.has(i)) return;
  marked.has(i) ? marked.delete(i) : marked.add(i);
  localStorage.setItem(KEY, JSON.stringify([...marked])); paint();
}}));
document.getElementById("export").addEventListener("click", () => {{
  const data = {{user: USER, asked: ASKED, locked: [...LOCKED], marked: [...marked].sort((a, b) => a - b),
    cuts: [...new Set([...LOCKED, ...marked])].sort((a, b) => a - b)}};
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 1)], {{type: "application/json"}}));
  a.download = "r1-" + USER + ".json"; a.click();
}});
paint();
</script></body></html>"""


def photo_url(out, root, user, file_name):
    """The address of a camroll photo in a page written to the folder out."""
    path = os.path.join(root, CAMROLL, user, "images", file_name)
    try:
        relative = os.path.relpath(path, out)
    except ValueError:  # Windows: out is on another drive
        return pathlib.Path(path).absolute().as_uri()
    return urllib.parse.quote(relative.replace(os.sep, "/"))


def r1_page(root, user, out):
    stream = read_stream(root, user)
    times = [t for _, t in stream]
    asked, locked = candidates(times)
    asked_set = set(asked)
    parts, day = [], None
    for i, (file_name, taken) in enumerate(stream):
        today = memories_recall.story_day(taken)
        if today != day:
            if day is not None:
                parts.append("</div>")
            parts.append(f'<div class="day">{today:%Y-%m-%d}</div><div class="strip">')
            day = today
        if i in asked_set:
            cls = "gap locked" if i in locked else "gap"
            parts.append(f'<div class="{cls}" data-i="{i}">间隔<br>{gap_text(times[i] - times[i - 1])}</div>')
        src = photo_url(out, root, user, file_name)
        parts.append(f'<img loading="lazy" src="{src}" title="{taken:%H:%M}">')
    parts.append("</div>")
    page = PAGE.format(user=html.escape(user), count=len(stream), asked=len(asked) - len(locked), locked=len(locked),
                       body="\n".join(parts), user_json=json.dumps(user), asked_json=json.dumps(asked),
                       locked_json=json.dumps(locked))
    os.makedirs(out, exist_ok=True)
    with open(os.path.join(out, f"{user}.html"), "w", encoding="utf-8") as file:
        file.write(page)
    return len(stream), len(asked) - len(locked), len(locked)


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="command", required=True)
    r1 = sub.add_parser("r1", help="event-boundary pages")
    r1.add_argument("--out", required=True)
    r1.add_argument("--users", default="")
    args = parser.parse_args()
    root = datasets.ROOT
    users = args.users.split(",") if args.users else sorted(
        d for d in os.listdir(os.path.join(root, CAMROLL)) if os.path.isdir(os.path.join(root, CAMROLL, d)))
    for user in users:
        count, asked, locked = r1_page(root, user, args.out)
        print(f"{user}\t{count} photos\t{asked} gaps to judge\t{locked} cross-day")


if __name__ == "__main__":
    main()
