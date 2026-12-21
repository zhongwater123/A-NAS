"""Stage 6: the "worth seeing" review of 30 days of memories (development only).

E2 gate 2 (选型卡 · B): out of the simulated year, take 30 days and show each
day's stories, in shuffled order, to be marked 值得看 / 一般 / 不该推. It passes
when the share marked 值得看 has a one-sided 95% Wilson lower bound of at least
0.80, and every 不该推 is traced to its cause. The gate itself is for the team
library (people judging their own photos); on camroll this is a dry run that
tries the page and gives a first number, judged by people looking at
strangers' photos as if they were their own.

    python -m eval.memories_review select --shown pipeline-...-shown.json --out stage6-stories.json
    python -m eval.memories_review page --stories stage6-stories.json [--titles stage6-titles.json] --out stage6.html
    python -m eval.memories_review score --stories stage6-stories.json --answers a.json b.json ...
    python -m eval.memories_review nas --export review/review.json --stories nas-stories.json --titles nas-titles.json

select picks USERS libraries by a hash of the user and DAYS days with at least
one story in each by a hash of the day, and writes those days' stories in
memories_pipeline's shown format, so memories_generate can title them. page
builds one self-contained HTML file: thumbnails are embedded, so it can be
handed to a reviewer as it is; answers stay in the browser until exported.
The titles are the product's: the captioned model version when G4 passed it,
else G1's template; with no --titles every story shows its template title.

Decided before anyone rates (2026-11-17): a story's label is the one most of
its reviewers gave, a tie goes to the lower label (不该推 < 一般 < 值得看), and
the gate counts stories, not ratings.

The dry run (three reviewers, 2026-11-18) agreed with each other no better than
chance (kappa -0.07 to 0.07), and strangers cannot tell whether a photo means
something. So the formal round (the user, 2026-11-18, page --form owner) asks the
library's owner two separate things: is the story right (right / has an error,
with the kind of error) and how much they like it (1-5). The gate is the share
of right stories (score_owner); liking is reported, never gated.

The strict reading (the user, 2026-12-07): owners clicked 对 for stories with
screenshots, near copies or wrong text, and a page bug left the error boxes
showing after 对, so a review is an error when it says 有错, ticks a concrete
error kind, or its note names one (read by hand, --notes). Ticking only 其他 is
not an error. The clicked share is reported beside it.

Answers are bound to what the owner saw (review of #983, 2026-12-11). A title
from memories_generate is used only when it was written for the same day and the
same key photos; otherwise the story falls back to its template title, and page
says how many did. Each story on the page carries a content version (a hash of
its id, cover, picks and the title, subtitle and lines shown); the page stores
and exports a rating with the version it was given for, and score recomputes
the versions from --stories and --titles: a rating for other content is listed
as stale and counted only in an estimate, never in the gate.

People and pets and themes are reviewed on the experimental NAS (the user,
2026-12-21; docs/architecture/photo-memories.md#第-11-步主人评审): the owners try
them in their libraries, and tools/memoryreview exports the stories each owner
was shown, with the title and line the app showed and the originals. nas turns
that export into stories and titles in the formats above, so page (with --photos
pointing at the export's photos) and score work on them unchanged and every
answer is bound to what the owner saw.
"""

import argparse
import base64
import collections
import hashlib
import html
import io
import json
import os
import statistics
from datetime import date

from PIL import Image, ImageOps

from eval import datasets, memories_data
from eval.memories_generate import key_order
from eval.memories_types import wilson_lower

USERS = 3
DAYS = 10
SEED = "stage6"
THUMB = 360
COVER = 720
LABELS = ("值得看", "一般", "不该推")
REASONS = ("照片重复", "照片质量差", "内容平淡", "照片不该放在一起", "隐私或敏感", "标题或文字不对", "其他")
KIND_NAMES = {"on_this_day": "那年今日", "event": "事件", "trip": "旅行", "person": "人物与宠物", "theme": "主题"}


def digest(*parts):
    return hashlib.sha256("|".join((SEED, *parts)).encode()).hexdigest()


def select_days(shown, users=USERS, days=DAYS):
    """The shown stories of `days` days in each of `users` libraries, both picked by hash."""
    by_user = collections.defaultdict(lambda: collections.defaultdict(list))
    for story in shown:
        by_user[story["user"]][story["day"]].append(story)
    chosen_users = sorted(by_user, key=lambda u: digest(u))[:users]
    picked = []
    for user in sorted(chosen_users):
        for day in sorted(sorted(by_user[user], key=lambda d: digest(user, d))[:days]):
            picked.extend(by_user[user][day])
    return picked


def story_label(ratings):
    """The label most reviewers gave; a tie goes to the lower one."""
    counts = collections.Counter(ratings)
    top = max(counts.values())
    tied = [label for label in LABELS if counts[label] == top]
    return max(tied, key=LABELS.index)


def score(stories, answers):
    """Per story label and the gate, from reviewers' exported answers."""
    ratings = collections.defaultdict(list)
    reasons = collections.defaultdict(list)
    comments = []  # problems ticked or notes written on any label, 值得看 included
    reviewers = []
    for answer in answers:
        reviewers.append(answer.get("reviewer") or "?")
        for sid, item in answer.get("ratings", {}).items():
            if item.get("label") in LABELS:
                ratings[sid].append(item["label"])
                review = {"reviewer": answer.get("reviewer"), "reasons": item.get("reasons") or [],
                          "note": item.get("note") or ""}
                if item["label"] == "不该推":
                    reasons[sid].append(review)
                if review["reasons"] or review["note"]:
                    comments.append(dict(review, story=sid, label=item["label"]))
    ids = {story_id(s): s for s in stories}
    labels = {sid: story_label(r) for sid, r in ratings.items() if sid in ids}
    counts = collections.Counter(labels.values())
    worth, n = counts["值得看"], len(labels)
    by_kind = collections.defaultdict(collections.Counter)
    for sid, label in labels.items():
        by_kind[ids[sid]["kind"]][label] += 1
    unrated = sorted(set(ids) - set(labels))
    return {"reviewers": reviewers, "stories": len(stories), "labelled": n, "labels": dict(counts),
            "worth_share": worth / n if n else None, "worth_lower": wilson_lower(worth, n) if n else None,
            # Only once every story is labelled: rating the easy ones first would lift the share.
            "passes": n > 0 and not unrated and wilson_lower(worth, n) >= 0.8, "by_kind": {k: dict(v) for k, v in by_kind.items()},
            "should_not_show": [{"story": sid, "kind": ids[sid]["kind"], "day": ids[sid]["day"],
                                 "reviews": reasons[sid]} for sid, label in sorted(labels.items())
                                if label == "不该推"],
            "unrated": unrated,
            "problems_ticked": dict(collections.Counter(r for c in comments for r in c["reasons"])),
            "comments": comments,
            "agreement": sum(len(set(r)) == 1 for r in ratings.values() if len(r) > 1)}


def rated(item):
    """One owner rating is finished, as the page's complete() says: right, or an
    error with its kind ticked, and a liking from 1 to 5."""
    like = item.get("like")
    liked = isinstance(like, int) and not isinstance(like, bool) and 1 <= like <= 5
    return liked and (item.get("ok") is True or (item.get("ok") is False and bool(item.get("reasons"))))


CONCRETE = frozenset({"照片重复", "照片质量差", "照片不该放在一起", "隐私或敏感", "标题或文字不对"})


def strict_ok(sid, item, note_errors=None, not_errors=()):
    """The strict reading of one review: False when it says 有错, ticks a concrete
    error kind or its note names one (`note_errors`: {story id: kind}, read by
    hand); `not_errors` lists stories whose ticked error was read as a
    misunderstanding (also by hand)."""
    if sid in not_errors:
        return True
    if item.get("ok") is False:
        return False
    return not (set(item.get("reasons") or ()) & CONCRETE) and sid not in (note_errors or {})


def score_owner(stories, answers, note_errors=None, not_errors=(), versions=None):
    """The formal round's gate (the user, 2026-11-18): a story is right when most of its
    reviewers say so, a tie counts as an error; the gate is the share of right
    stories (Wilson lower bound >= 0.80). Liking (1-5) is reported, never gated:
    a story's liking is the median of its reviewers' (the lower middle on a tie).
    Only owners count: an answer names its library (page --user) and its ratings of
    stories from any other library are left out. The round counts only when every
    story is rated (unrated empty): leaving the hard ones out would lift the share.
    A review's verdict is the strict reading (strict_ok, the user 2026-12-07); the
    share by what owners clicked is "clicked_right".
    versions ({story id: content version}, from shown_versions; the score command always
    passes it): a rating given for another version of a story (other photos or title) is
    stale; stale ratings are counted only in "estimate", never in the gate."""
    oks, likes, reviews = collections.defaultdict(list), collections.defaultdict(list), collections.defaultdict(list)
    clicked, stale = collections.defaultdict(list), collections.defaultdict(list)
    reviewers, ignored, unfinished = [], 0, 0
    for answer in answers:
        reviewers.append(answer.get("reviewer") or "?")
        library = answer.get("library")
        for sid, item in answer.get("ratings", {}).items():
            if not library or sid.split("|", 1)[0] != library:
                ignored += 1
                continue
            if not rated(item):  # the page's complete(): an unfinished rating leaves the story unrated
                unfinished += 1
                continue
            if versions is not None and item.get("version") != versions.get(sid):
                stale[sid].append(strict_ok(sid, item, note_errors, not_errors))
                continue
            if item.get("ok") in (True, False):
                verdict = strict_ok(sid, item, note_errors, not_errors)
                oks[sid].append(verdict)
                clicked[sid].append(item["ok"])
                reviews[sid].append({"reviewer": answer.get("reviewer"), "ok": verdict, "clicked": item["ok"],
                                     "reasons": item.get("reasons") or [], "note": item.get("note") or "",
                                     "note_error": (note_errors or {}).get(sid)})
            if isinstance(item.get("like"), int) and 1 <= item["like"] <= 5:
                likes[sid].append(item["like"])
    ids = {story_id(s): s for s in stories}
    right = {sid: sum(v) > len(v) / 2 for sid, v in oks.items() if sid in ids}
    liking = {sid: statistics.median_low(v) for sid, v in likes.items() if sid in ids}
    n, k = len(right), sum(right.values())
    clicked_k = sum(sum(v) > len(v) / 2 for sid, v in clicked.items() if sid in ids)
    unrated = sorted(set(ids) - set(right))
    # The estimate: where a story has no rating of what is shown now, its stale ratings stand in.
    guess = {**{sid: sum(v) > len(v) / 2 for sid, v in stale.items() if sid in ids}, **right}
    estimate = {"rated": len(guess), "right": sum(guess.values()),
                "right_lower": wilson_lower(sum(guess.values()), len(guess)) if guess else None,
                "from_stale": sorted(set(guess) - set(right))}
    by_kind = collections.defaultdict(lambda: {"right": 0, "error": 0, "likes": []})
    for sid, ok in right.items():
        by_kind[ids[sid]["kind"]]["right" if ok else "error"] += 1
    for sid, value in liking.items():
        by_kind[ids[sid]["kind"]]["likes"].append(value)
    return {"form": "owner", "reviewers": reviewers, "stories": len(stories), "rated": n, "right": k,
            "right_share": k / n if n else None, "right_lower": wilson_lower(k, n) if n else None,
            "clicked_right": clicked_k, "clicked_lower": wilson_lower(clicked_k, n) if n else None,
            "complete": n > 0 and not unrated,
            "passes": n > 0 and not unrated and wilson_lower(k, n) >= 0.8,
            "ignored_not_owner": ignored, "unfinished": unfinished,
            "stale": sum(len(v) for v in stale.values()), "estimate": estimate,
            "errors": [{"story": sid, "kind": ids[sid]["kind"], "day": ids[sid]["day"], "reviews": reviews[sid]}
                       for sid, ok in sorted(right.items()) if not ok],
            "error_reasons": dict(collections.Counter(
                r for rs in reviews.values() for v in rs if not v["ok"]
                for r in sorted(set(v["reasons"]) | ({v["note_error"]} if v["note_error"] else set())))),
            "liking": dict(sorted(collections.Counter(liking.values()).items())),
            "liking_mean": sum(liking.values()) / len(liking) if liking else None,
            "by_kind": {kind: {"right": v["right"], "error": v["error"],
                               "liking_mean": sum(v["likes"]) / len(v["likes"]) if v["likes"] else None}
                        for kind, v in by_kind.items()},
            "unrated": unrated,
            "notes": [dict(v, story=sid) for sid, rs in sorted(reviews.items()) for v in rs if v["note"]]}


def story_id(story):
    return f"{story['user']}|{story['day']}|{story['key']}"


class PhotoFiles:
    """Photo bytes by key: camroll:<user>/<id> from the user's images.zip, teamlib:P<n>/<path> from
    teamlib/P<n>/<path> (the team library's export, memories_data.teamlib_jobs), nas:<library>/<file> from
    the photos directory of a tools/memoryreview export."""

    def __init__(self, base=None, nas=None):
        self.base = base
        self.nas = nas
        self.archives = {}

    def read(self, key):
        source, rest = key.split(":", 1)
        library, path = rest.split("/", 1)
        if source == "nas":
            if not self.nas:
                raise ValueError(f"{key} is in a NAS export: pass its photos directory (--photos)")
            with open(os.path.join(self.nas, os.path.basename(path)), "rb") as file:
                return file.read()
        if source == "teamlib":
            with open(os.path.join(self.base or datasets.ROOT, "teamlib", library, *path.split("/")), "rb") as file:
                return file.read()
        if library not in self.archives:
            self.archives[library] = memories_data.Archive(library, self.base)
        return self.archives[library].read(path)

    def close(self):
        for archive in self.archives.values():
            archive.close()


def thumbnail(files, key, edge):
    if key.lower().endswith((".heic", ".heif")):
        import pillow_heif  # phones' HEIC originals; a NAS export keeps them as they are

        pillow_heif.register_heif_opener()
    with Image.open(io.BytesIO(files.read(key))) as opened:
        image = ImageOps.exif_transpose(opened).convert("RGB")
    image.thumbnail((edge, edge), Image.Resampling.LANCZOS)
    out = io.BytesIO()
    image.save(out, format="JPEG", quality=82)
    return "data:image/jpeg;base64," + base64.b64encode(out.getvalue()).decode()


def titles_by_story(path):
    """{user|key: {title, subtitle, lines, source, day, key_photos}} from memories_generate's output;
    day and key_photos say which version of the story the title was written for."""
    if not path:
        return {}
    with open(path, encoding="utf-8") as file:
        data = json.load(file)
    out = {}
    for s in data.get("stories", []):
        version = s.get("captioned") or {}
        written = {"day": s.get("day"), "key_photos": s.get("key_photos")}
        if version.get("source") == "model":
            lines = [seg.get("line", "") for seg in version.get("segments", []) if seg.get("line")]
            out[f"{s['user']}|{s['key']}"] = {"title": version.get("title", ""), "subtitle": version.get("subtitle", ""),
                                              "lines": lines, "source": "model", **written}
        else:
            out[f"{s['user']}|{s['key']}"] = {"title": s.get("template_title", ""),
                                              "subtitle": s.get("template_subtitle", ""), "lines": [],
                                              "source": "template", **written}
    return out


def shown_title(story, titles):
    """(title, subtitle, lines, source) the page shows: memories_generate's when it was written for this
    day and these key photos; else the template ("stale" when a title for another version was set aside)."""
    written = titles.get(f"{story['user']}|{story['key']}")
    if written and written.get("day") == story["day"] and written.get("key_photos") == key_order(story):
        return written["title"], written["subtitle"], written["lines"], written["source"]
    return (*fallback_title(story), [], "stale" if written else "template")


def content_version(story, title, subtitle, lines):
    """What the owner sees of a story: its id, cover, photos and words."""
    seen = [story_id(story), story.get("cover"), story.get("picks"), title, subtitle, lines]
    return hashlib.sha256(json.dumps(seen, ensure_ascii=False).encode()).hexdigest()[:16]


def shown_versions(stories, titles):
    """{story id: content version} of the page build_page makes from the same stories and titles."""
    return {story_id(s): content_version(s, *shown_title(s, titles)[:3]) for s in stories}


def fallback_title(story):
    """G1's template, as near as the shown log allows (the real one comes from memories_generate)."""
    day = date.fromisoformat(story["day"])
    if story["kind"] == "on_this_day":
        year = int(story["key"].rsplit(":", 1)[1])
        return f"{day.year - year} 年前的今天", f"{year} 年 {day.month} 月 {day.day} 日"
    if story["kind"] in ("person", "theme"):
        return KIND_NAMES[story["kind"]], f"{len(story['picks'])} 张"
    when = story["key"].split(":", 1)[1][:10]
    y, m, d = when.split("-")
    return f"{int(y)} 年 {int(m)} 月 {int(d)} 日", f"{len(story['picks'])} 张"


def rating_html(form):
    """The questions under each story: worth (stage 6 dry run) or owner (the formal round)."""
    if form == "owner":
        ok = "".join(f'<button type="button" data-v="{v}">{k} {t}</button>' for k, v, t in ((1, 1, "对"), (2, 0, "有错")))
        like = "".join(f'<button type="button" data-v="{v}">{v}</button>' for v in range(1, 6))
        return f"""<div class="q"><span>推得对吗</span><div class="rate" data-q="ok">{ok}</div></div>
  <div class="why" hidden>{''.join(f'<label><input type="checkbox" value="{r}">{r}</label>' for r in ERRORS)}</div>
  <div class="q"><span>喜欢程度</span><div class="rate" data-q="like">{like}</div><span class="scale">1 不想看 · 5 很想点开</span></div>
  <input type="text" class="note" placeholder="想说的都可以写在这里（可不填）">"""
    return f"""<div class="rate" role="group" aria-label="评价">{''.join(
      f'<button type="button" data-label="{label}">{i} {label}</button>' for i, label in enumerate(LABELS, 1))}</div>
  <div class="why" hidden>{''.join(f'<label><input type="checkbox" value="{r}">{r}</label>' for r in REASONS)}
    <input type="text" class="note" placeholder="说一句原因（可不填）"></div>"""


def from_export(export):
    """(stories, titles) from a tools/memoryreview export: the stories in memories_pipeline's shown format,
    with nas: keys in the order the app showed the photos, and the titles in memories_generate's format, each
    the title and line the app showed, written for that day and those photos."""
    stories, written = [], []
    for m in export["memories"]:
        keys = {p["id"]: f"nas:{m['libraryId']}/{os.path.basename(p['file'])}" for p in m["photos"]}
        picks = [keys[p["id"]] for p in m["photos"]]
        story = {"user": m["libraryId"], "day": m["day"], "kind": m["kind"], "key": m["key"], "picks": picks,
                 "cover": keys.get(m["coverId"], picks[0] if picks else "")}
        stories.append(story)
        title = {"user": story["user"], "key": story["key"], "day": story["day"], "kind": story["kind"],
                 "key_photos": key_order(story)}
        if m["titleSource"] == "model":
            title["captioned"] = {"source": "model", "title": m["title"], "subtitle": m["why"], "segments": []}
        else:
            title.update(template_title=m["title"], template_subtitle=m["why"])
        written.append(title)
    return stories, {"stories": written}


def build_page(stories, titles, base=None, form="worth", round_tag="", nas=None):
    """round_tag (e.g. "-round2") gives a later page of the same library its own answers in the browser
    and its own export file, so a member who rated an earlier page starts this one blank."""
    users = sorted({s["user"] for s in stories})
    if form == "owner" and len(users) != 1:
        raise ValueError(f"an owner page holds one library, got {len(users)}: pass --user")
    library_name = {u: "图库 " + "ABCDEFGH"[i] for i, u in enumerate(users)}
    by_day = collections.defaultdict(list)
    for s in stories:
        by_day[(s["user"], s["day"])].append(s)
    order = sorted(by_day, key=lambda d: digest("order", *d))
    files = PhotoFiles(base, nas)
    cards, count = [], 0
    try:
        for n, (user, day) in enumerate(order, 1):
            when = date.fromisoformat(day)
            group = sorted(by_day[(user, day)], key=lambda s: digest("story", story_id(s)))
            label = "" if form == "owner" else f"{library_name[user]} · "
            cards.append(f'<section class="day"><h2>第 {n} 天 · {label}推送日 '
                         f'{when.year} 年 {when.month} 月 {when.day} 日 · 这天推了 {len(group)} 个</h2>')
            for s in group:
                count += 1
                if count > 1 and count % 10 == 1:
                    cards.append('<aside class="again">口径提醒：' + RULES[form] + '</aside>')
                title, subtitle, lines, _source = shown_title(s, titles)
                cover = thumbnail(files, s["cover"], COVER)
                thumbs = "".join(f'<img loading="lazy" src="{thumbnail(files, k, THUMB)}" alt="">'
                                 for k in s["picks"] if k != s["cover"])
                story_lines = "".join(f"<li>{html.escape(line)}</li>" for line in lines)
                version = content_version(s, title, subtitle, lines)
                cards.append(f"""<article class="story" data-id="{html.escape(story_id(s))}" data-version="{version}">
  <div class="meta"><span class="kind">{KIND_NAMES.get(s['kind'], s['kind'])}</span><span class="n">#{count}</span></div>
  <img class="cover" src="{cover}" alt="">
  <h3>{html.escape(title)}</h3><p class="sub">{html.escape(subtitle)}</p>
  {f'<ol class="lines">{story_lines}</ol>' if story_lines else ''}
  <div class="grid">{thumbs}</div>
  {rating_html(form)}
</article>""")
            cards.append("</section>")
    finally:
        files.close()
    page = PAGE_OWNER if form == "owner" else PAGE
    return page.replace("{{STYLE}}", STYLE).replace("{{RULE}}", RULES[form]).replace("{{COUNT}}", str(count)).replace(
        "{{DAYS}}", str(len(order))).replace("{{LIBRARY}}", json.dumps(users[0] if users else "")).replace(
        "{{BODY}}", "\n".join(cards)).replace("{{ROUND}}", round_tag).replace(
        "{{EXTRA}}", ROUND_NOTE if round_tag else "").replace("{{DAYS_NOTE}}", NAS_DAYS if nas else SIMULATED_DAYS)


RULE_TEXT = ("假设这是你自己的相册，这一天打开时看到它。值得看：会点开、愿意看完；一般：不讨厌，但不太会点开；"
             "不该推：推出来是个错误，比如照片重复、拍糊了、不该放在一起、隐私或敏感、标题写错。拿不准选“一般”。")
OWNER_RULE = ("推得对：这个故事出现在你的相册里没有错——照片该在一起、没有重复或废片、没有不该出现的内容、"
              "标题和文字说的是真的；有一处不对就选“有错”，勾出是哪类。喜欢程度：1 不想看，5 很想点开，"
              "和对不对分开打。")
RULES = {"worth": RULE_TEXT, "owner": OWNER_RULE}
SIMULATED_DAYS = ("每天的“推送日”是模拟的：假设你从下一年起每天打开相册，系统在那一天会推什么。所以“1 年前的今天”指的是"
                  "推送日的一年前，不是今天的一年前；请按推送日那天看到它来判断。")
NAS_DAYS = ("这些是你在相册里打开“试用未评审的回忆”以后，相册在这些推送日真的推给你的故事，照片、标题和下面那句说明"
            "都和你在相册里看到的一样。请按推送日那天看到它来判断。")
ROUND_NOTE = ("\n<p><b>这是补评页</b>：你后来传了新照片，系统多推出了下面这几个故事（或换了其中的照片）。"
              "之前评过的不用再评。</p>")
ERRORS = ("照片重复", "照片质量差", "照片不该放在一起", "隐私或敏感", "标题或文字不对", "其他")

STYLE = """:root{--ink:#1f2328;--muted:#656d76;--line:#d8dee4;--bg:#f6f8fa;--card:#fff;--accent:#0b6bcb;--bad:#b42318;--ok:#1a7f37}
@media (prefers-color-scheme: dark){:root{--ink:#e6edf3;--muted:#9198a1;--line:#30363d;--bg:#0d1117;--card:#161b22;--accent:#4493f8;--bad:#f85149;--ok:#3fb950}}
*{box-sizing:border-box}
body{font:15px/1.55 system-ui,"PingFang SC","Microsoft YaHei",sans-serif;margin:0;background:var(--bg);color:var(--ink)}
header{position:sticky;top:0;z-index:3;background:var(--card);border-bottom:1px solid var(--line);padding:10px 16px}
header .row{display:flex;flex-wrap:wrap;gap:8px 16px;align-items:center}
header p{margin:6px 0 0;color:var(--muted);font-size:13px;max-width:70em}
input[type=text]{font:inherit;padding:4px 8px;border:1px solid var(--line);border-radius:6px;background:var(--bg);color:var(--ink)}
button{font:inherit;padding:5px 12px;border:1px solid var(--line);border-radius:6px;background:var(--card);color:var(--ink);cursor:pointer}
main{max-width:880px;margin:0 auto;padding:12px 16px 80px}
.day h2{font-size:14px;color:var(--muted);font-weight:600;margin:24px 0 8px}
.story{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:14px;margin:0 0 14px}
.story.done{border-color:var(--accent)}
.meta{display:flex;justify-content:space-between;color:var(--muted);font-size:13px}
.kind{font-weight:600}
.cover{width:100%;max-height:440px;object-fit:contain;border-radius:8px;background:var(--bg);margin-top:6px}
h3{margin:10px 0 0;font-size:19px}
.sub{margin:2px 0 6px;color:var(--muted)}
.lines{margin:4px 0 8px;padding-left:1.4em}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(120px,1fr));gap:4px}
.grid img{width:100%;aspect-ratio:1;object-fit:cover;border-radius:4px;background:var(--bg)}
.rate{display:flex;flex-wrap:wrap;gap:8px;margin-top:10px}
.rate button[aria-pressed=true]{background:var(--accent);border-color:var(--accent);color:#fff}
.rate button[data-label=不该推][aria-pressed=true]{background:var(--bad);border-color:var(--bad)}
.why{display:flex;flex-wrap:wrap;gap:6px 14px;margin-top:8px;font-size:14px}
.why[hidden]{display:none}
.why .note{flex:1 1 100%}
.again{border-left:3px solid var(--accent);padding:6px 10px;margin:8px 0 14px;color:var(--muted);font-size:13px;background:var(--card)}
.intro{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:14px 18px;margin:12px 0}
.intro h1{font-size:20px;margin:0 0 6px}.intro ol{margin:6px 0;padding-left:1.4em}.intro .muted,.credit{color:var(--muted);font-size:13px}
.warn{background:var(--bad);color:#fff;padding:10px 14px;border-radius:8px;margin:12px 0;font-weight:600}
.credit{max-width:880px;margin:0 auto;padding:0 16px 40px}
.q{display:flex;flex-wrap:wrap;align-items:center;gap:6px 10px;margin-top:10px}.q>span{color:var(--muted);font-size:14px;min-width:5em}
.q .rate{margin-top:0}.rate button[data-v="0"][aria-pressed=true]{background:var(--bad);border-color:var(--bad)}
.story .note{width:100%;margin-top:8px}
"""

PAGE = """<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>回忆评审 · 30 天</title>
<style>
{{STYLE}}</style></head><body>
<header><div class="row"><b>回忆评审 · {{DAYS}} 天 · {{COUNT}} 个故事</b>
<label>你的名字 <input type="text" id="who" size="8"></label>
<span id="progress"></span><button type="button" id="next">下一个没评的</button><button type="button" id="export">导出 JSON</button></div>
<p>{{RULE}} 快捷键：鼠标停在一个故事上，按 1 / 2 / 3。</p></header>
<main><div class="warn" id="nostore" hidden>这个窗口存不住答案（可能是聊天软件或邮件的预览）。请先把文件保存到电脑，再用 Chrome 或 Edge 打开。</div>
<section class="intro"><h1>相册“回忆”评审</h1>
<p>A-NAS 相册要做一个“回忆”功能：每天从相册里挑出一两段值得回看的时光，配好照片和标题推给你。这一页是离线评审：系统按天推出的 {{COUNT}} 个故事，来自三个公开图库（陌生人的 Flickr 照片）。</p>
<ol><li>在页面顶部填上你的名字。</li>
<li>把每个图库当成你自己的相册，看完每个故事选一档：<b>值得看</b>、<b>一般</b>或<b>不该推</b>。选完可以勾出问题、写一句备注，值得看的也可以。</li>
<li>评完点顶部的“导出 JSON”，把下载下来的文件发回给发你这个页面的人。</li></ol>
<p class="muted">每个故事 1–2 分钟，全部约 1 小时。答案自动存在这个浏览器里，可以分几次评，下次用同一个浏览器打开这个文件就能接着评。请用电脑上的 Chrome 或 Edge 打开，不要在钉钉、飞书或邮件的预览窗口里评。</p></section>
{{BODY}}</main>
<footer class="credit">照片来自 camroll-yfcc20：YFCC100M 中 20 位 Flickr 用户公开的照片（CC BY-NC-SA 4.0），只用于内部评测，请不要外传。</footer>
<script>
const KEY = "s6-review-v1";
let state = {};
try { state = JSON.parse(localStorage.getItem(KEY) || "{}"); } catch (e) { state = {}; }
state.ratings = state.ratings || {};
const save = () => { try { localStorage.setItem(KEY, JSON.stringify(state)); } catch (e) {} };
try { localStorage.setItem("s6-probe", "1"); localStorage.removeItem("s6-probe"); }
catch (e) { document.getElementById("nostore").hidden = false; }
const who = document.getElementById("who");
who.value = state.reviewer || "";
who.addEventListener("input", () => { state.reviewer = who.value.trim(); save(); });
const stories = [...document.querySelectorAll(".story")];
function paint(card) {
  const r = state.ratings[card.dataset.id] || {};
  card.querySelectorAll(".rate button").forEach(b => b.setAttribute("aria-pressed", String(b.dataset.label === r.label)));
  const why = card.querySelector(".why");
  why.hidden = !r.label;
  why.querySelectorAll("input[type=checkbox]").forEach(c => c.checked = (r.reasons || []).includes(c.value));
  why.querySelector(".note").value = r.note || "";
  card.classList.toggle("done", !!r.label);
}
const unrated = () => stories.filter(c => !(state.ratings[c.dataset.id] || {}).label);
function progress() {
  const n = stories.length - unrated().length;
  document.getElementById("progress").textContent = `已评 ${n} / ${stories.length}`;
}
function rate(card, label) {
  const id = card.dataset.id, r = state.ratings[id] || {};
  r.label = label;
  state.ratings[id] = r; save(); paint(card); progress();
}
let hovered = null;
stories.forEach(card => {
  card.addEventListener("mouseenter", () => hovered = card);
  card.querySelectorAll(".rate button").forEach(b => b.addEventListener("click", () => rate(card, b.dataset.label)));
  card.querySelectorAll(".why input[type=checkbox]").forEach(c => c.addEventListener("change", () => {
    const r = state.ratings[card.dataset.id]; if (!r) return;
    r.reasons = [...card.querySelectorAll(".why input[type=checkbox]:checked")].map(x => x.value); save();
  }));
  card.querySelector(".why .note").addEventListener("input", e => {
    const r = state.ratings[card.dataset.id]; if (!r) return; r.note = e.target.value; save();
  });
  paint(card);
});
document.addEventListener("keydown", e => {
  if (!hovered || e.target.tagName === "INPUT") return;
  const label = {"1": "值得看", "2": "一般", "3": "不该推"}[e.key];
  if (label) rate(hovered, label);
});
document.getElementById("next").addEventListener("click", () => {
  const left = unrated();
  if (!left.length) { alert("都评完了，可以导出 JSON 了。"); return; }
  left[0].scrollIntoView({behavior: "smooth", block: "center"}); hovered = left[0];
});
document.getElementById("export").addEventListener("click", () => {
  if (!state.reviewer) { alert("请先在页面顶部填上你的名字。"); who.focus(); return; }
  const left = unrated().length;
  if (left && !confirm(`还有 ${left} 个故事没评，确定现在导出吗？`)) return;
  const data = {reviewer: state.reviewer || "", exported: new Date().toISOString(), ratings: state.ratings};
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 1)], {type: "application/json"}));
  a.download = "s6-" + (state.reviewer || "review") + ".json"; a.click();
});
progress();
</script></body></html>"""

# The formal round (the user, 2026-11-18): the owner rates the stories from their own
# library, "推得对吗" (right / has an error) apart from "喜欢程度" (1-5).
PAGE_OWNER = """<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>回忆评审</title>
<style>
{{STYLE}}</style></head><body>
<header><div class="row"><b>回忆评审 · {{DAYS}} 天 · {{COUNT}} 个故事</b>
<label>你的名字 <input type="text" id="who" size="8"></label>
<span id="progress"></span><button type="button" id="next">下一个没评的</button><button type="button" id="export">导出 JSON</button></div>
<p>{{RULE}} 快捷键：鼠标停在一个故事上，按 1 对、2 有错。</p></header>
<main><div class="warn" id="nostore" hidden>这个窗口存不住答案（可能是聊天软件或邮件的预览）。请先把文件保存到电脑，再用 Chrome 或 Edge 打开。</div>
<section class="intro"><h1>相册“回忆”评审</h1>
<p>A-NAS 相册的“回忆”功能每天从你的相册里挑出一两段时光，配好照片和标题推给你。下面是它在你自己的相册上按天推出的 {{COUNT}} 个故事，请你作为相册的主人来评。</p>{{EXTRA}}
<p class="muted">{{DAYS_NOTE}}</p>
<ol><li>在页面顶部填上你的名字。</li>
<li>每个故事回答两件事：<b>推得对吗</b>（对，或有错；有错就勾出是哪类）和<b>喜欢程度</b>（1–5）。两件事分开打：一个推得没错的故事，你也可以不太喜欢。</li>
<li>评完点顶部的“导出 JSON”，把下载下来的文件发回给发你这个页面的人。</li></ol>
<p class="muted">每个故事约 1 分钟。答案自动存在这个浏览器里，可以分几次评，下次用同一个浏览器打开这个文件就能接着评。请用电脑上的 Chrome 或 Edge 打开，不要在钉钉、飞书或邮件的预览窗口里评。这些是你自己的照片，页面只在你的电脑上打开，不会上传。</p></section>
{{BODY}}</main>
<script>
const KEY = "s6-owner-v1{{ROUND}}", LIBRARY = {{LIBRARY}};
let state = {};
try { state = JSON.parse(localStorage.getItem(KEY) || "{}"); } catch (e) { state = {}; }
state.ratings = state.ratings || {};
const save = () => { try { localStorage.setItem(KEY, JSON.stringify(state)); } catch (e) {} };
try { localStorage.setItem("s6-probe", "1"); localStorage.removeItem("s6-probe"); }
catch (e) { document.getElementById("nostore").hidden = false; }
const who = document.getElementById("who");
who.value = state.reviewer || "";
who.addEventListener("input", () => { state.reviewer = who.value.trim(); save(); });
const stories = [...document.querySelectorAll(".story")];
// A rating counts for the version of the story it was given for: other photos or another title start blank.
const cur = card => { const r = state.ratings[card.dataset.id]; return r && r.version === card.dataset.version ? r : null; };
const rec = card => cur(card) || (state.ratings[card.dataset.id] = {version: card.dataset.version});
// An error counts as rated only with its kind ticked (E2 gate 2 traces every error).
const complete = r => r && (r.ok === true || (r.ok === false && (r.reasons || []).length > 0)) && r.like >= 1;
function paint(card) {
  const r = cur(card) || {};
  card.querySelectorAll('.rate[data-q="ok"] button').forEach(b =>
    b.setAttribute("aria-pressed", String(r.ok !== undefined && (b.dataset.v === "1") === r.ok)));
  card.querySelectorAll('.rate[data-q="like"] button').forEach(b => b.setAttribute("aria-pressed", String(+b.dataset.v === r.like)));
  const why = card.querySelector(".why");
  why.hidden = r.ok !== false;
  why.querySelectorAll("input[type=checkbox]").forEach(c => c.checked = (r.reasons || []).includes(c.value));
  card.querySelector(".note").value = r.note || "";
  card.classList.toggle("done", complete(r));
}
const unrated = () => stories.filter(c => !complete(cur(c)));
function progress() {
  const n = stories.length - unrated().length;
  document.getElementById("progress").textContent = `已评 ${n} / ${stories.length}`;
}
function setOk(card, ok) { const r = rec(card); r.ok = ok; if (ok) delete r.reasons; save(); paint(card); progress(); }
function setLike(card, v) { rec(card).like = v; save(); paint(card); progress(); }
let hovered = null;
stories.forEach(card => {
  card.addEventListener("mouseenter", () => hovered = card);
  card.querySelectorAll('.rate[data-q="ok"] button').forEach(b => b.addEventListener("click", () => setOk(card, b.dataset.v === "1")));
  card.querySelectorAll('.rate[data-q="like"] button').forEach(b => b.addEventListener("click", () => setLike(card, +b.dataset.v)));
  card.querySelectorAll(".why input[type=checkbox]").forEach(c => c.addEventListener("change", () => {
    rec(card).reasons = [...card.querySelectorAll(".why input[type=checkbox]:checked")].map(x => x.value); save();
  }));
  card.querySelector(".note").addEventListener("input", e => { rec(card).note = e.target.value; save(); });
  paint(card);
});
document.addEventListener("keydown", e => {
  if (!hovered || e.target.tagName === "INPUT") return;
  if (e.key === "1") setOk(hovered, true);
  if (e.key === "2") setOk(hovered, false);
});
document.getElementById("next").addEventListener("click", () => {
  const left = unrated();
  if (!left.length) { alert("都评完了，可以导出 JSON 了。"); return; }
  left[0].scrollIntoView({behavior: "smooth", block: "center"}); hovered = left[0];
});
document.getElementById("export").addEventListener("click", () => {
  if (!state.reviewer) { alert("请先在页面顶部填上你的名字。"); who.focus(); return; }
  const left = unrated().length;
  if (left && !confirm(`还有 ${left} 个故事没评完（两件事都要选，选了“有错”还要勾出是哪类）。这一轮要全部评完才算数，确定现在导出吗？`)) return;
  const data = {form: "owner", library: LIBRARY, round: "{{ROUND}}", reviewer: state.reviewer || "", exported: new Date().toISOString(),
    ratings: Object.fromEntries(stories.map(c => [c.dataset.id, cur(c)]).filter(([, r]) => r))};
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 1)], {type: "application/json"}));
  a.download = "s6-" + (state.reviewer || "review") + "{{ROUND}}.json"; a.click();
});
progress();
</script></body></html>"""


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="command", required=True)
    pick = sub.add_parser("select", help="pick the 30 days and write their stories")
    pick.add_argument("--shown", required=True, help="memories_pipeline's -shown.json")
    pick.add_argument("--users", type=int, default=USERS)
    pick.add_argument("--days", type=int, default=DAYS)
    pick.add_argument("--out", required=True)
    page = sub.add_parser("page", help="build the review page")
    page.add_argument("--stories", required=True)
    page.add_argument("--titles", help="memories_generate's output for these stories")
    page.add_argument("--user", help="only this library's stories (an owner page holds one library)")
    page.add_argument("--form", choices=("worth", "owner"), default="worth",
                      help="worth: the camroll dry run; owner: the formal round, owners rate their own library")
    page.add_argument("--round", default="", help="a later page's tag, e.g. -round2 (own browser storage and export name)")
    page.add_argument("--photos", help="the photos directory of a tools/memoryreview export (nas: keys)")
    page.add_argument("--out", required=True)
    rate = sub.add_parser("score", help="labels and the gate from exported answers")
    rate.add_argument("--stories", required=True)
    rate.add_argument("--answers", nargs="+", required=True)
    rate.add_argument("--titles", help="owner form: the same titles file the page was built with (answers are "
                                       "matched to the photos and titles shown)")
    rate.add_argument("--notes", help="owner form: JSON {\"note_errors\": {story: kind}, \"not_errors\": [story]}, "
                                       "read by hand from the notes")
    rate.add_argument("--out")
    nas = sub.add_parser("nas", help="stories and titles from a tools/memoryreview export")
    nas.add_argument("--export", required=True, help="the export's review.json")
    nas.add_argument("--stories", required=True)
    nas.add_argument("--titles", required=True)
    args = parser.parse_args()
    if args.command == "select":
        with open(args.shown, encoding="utf-8") as file:
            stories = select_days(json.load(file), args.users, args.days)
        with open(args.out, "w", encoding="utf-8") as file:
            json.dump(stories, file, ensure_ascii=False, indent=1)
        kinds = collections.Counter(s["kind"] for s in stories)
        print(f"{len({(s['user'], s['day']) for s in stories})} days, {len(stories)} stories {dict(kinds)} -> {args.out}")
    elif args.command == "page":
        with open(args.stories, encoding="utf-8") as file:
            stories = json.load(file)
        if args.user:
            stories = [s for s in stories if s["user"] == args.user]
        titles = titles_by_story(args.titles)
        stale = [story_id(s) for s in stories if shown_title(s, titles)[3] == "stale"]
        if stale:
            print(f"{len(stale)} titles were written for other photos or another day; their template titles are "
                  f"shown: {', '.join(stale[:5])}{' ...' if len(stale) > 5 else ''}")
        text = build_page(stories, titles, form=args.form, round_tag=args.round, nas=args.photos)
        with open(args.out, "w", encoding="utf-8") as file:
            file.write(text)
        print(f"{len(stories)} stories, {len(text) / 2**20:.1f} MiB -> {args.out}")
    elif args.command == "nas":
        with open(args.export, encoding="utf-8") as file:
            export = json.load(file)
        stories, titles = from_export(export)
        for path, data in ((args.stories, stories), (args.titles, titles)):
            with open(path, "w", encoding="utf-8") as file:
                json.dump(data, file, ensure_ascii=False, indent=1)
        for lib in export["libraries"]:
            kinds = collections.Counter(s["kind"] for s in stories if s["user"] == lib["id"])
            state = f"left out, {lib['skipped']}" if lib.get("skipped") else f"{dict(kinds)} for {lib['reviewer']}"
            print(f"{lib['kind']} {lib['id']}: {state}")
        print(f"{len(stories)} stories -> {args.stories}, {args.titles}; one owner page per library: page --stories "
              f"{args.stories} --titles {args.titles} --photos <export>/photos --form owner --user <library> --out ...")
    else:
        with open(args.stories, encoding="utf-8") as file:
            stories = json.load(file)
        answers = []
        for path in args.answers:
            with open(path, encoding="utf-8") as file:
                answers.append(json.load(file))
        owner = any(a.get("form") == "owner" for a in answers)
        notes = {}
        if args.notes:
            with open(args.notes, encoding="utf-8") as file:
                notes = json.load(file)
        report = (score_owner(stories, answers, notes.get("note_errors"), set(notes.get("not_errors", ())),
                              versions=shown_versions(stories, titles_by_story(args.titles)))
                  if owner else score(stories, answers))
        text = json.dumps(report, ensure_ascii=False, indent=1)
        if args.out:
            with open(args.out, "w", encoding="utf-8") as file:
                file.write(text)
        print(text)


if __name__ == "__main__":
    main()
