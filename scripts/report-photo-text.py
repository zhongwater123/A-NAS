#!/usr/bin/env python3
"""Read-only check of photo OCR on the experimental NAS (step 6 acceptance).

Run as the photo service account. Print aggregate statistics to stdout.
"""

import collections
import datetime
import itertools
import json
import re
import sqlite3
import statistics
import sys
from pathlib import Path

CATALOG = sys.argv[1] if len(sys.argv) > 1 else "/srv/a-nas/data/photos/catalog.db"
AI_SLICE = Path("/sys/fs/cgroup/anas.slice/anas-ai.slice")
# Asset names that say a photo is a screenshot; only their count is printed.
SCREENSHOT = re.compile(r"screenshot|screen[ _]shot|截屏|截图|屏幕快照|snipaste", re.I)
# The derivations as internal/photos names them (textDerivation, embeddingDerivation).
OCR, EMBEDDING = "ocr/v1", "embedding/v1"


def share(part, whole):
    return f"{part}/{whole} ({100 * part / whole:.1f}%)" if whole else f"{part}/0"


def report_readings(rows, photos):
    # The timing report includes historical rows. Only live photos contribute
    # to the other counts. Never retain a catalog's worth of field/check JSON.
    timestamps = []
    models = collections.Counter()
    finishes = collections.Counter()
    kinds = collections.Counter()
    fields_by_kind = collections.defaultdict(collections.Counter)
    reasons = collections.Counter()
    field_error = None
    for object_id, model, kind, finish, fields, checks, created_at in rows:
        timestamps.append(created_at)
        if object_id not in photos:
            continue
        models[model] += 1
        finishes[finish] += 1
        kinds[kind] += 1
        if field_error is not None:
            continue
        try:
            values = json.loads(fields or "null") or {}
            results = json.loads(checks or "null") or {}
            for name in values:
                tally = fields_by_kind[kind]
                tally["fields"] += 1
                check = results.get(name, {})
                if check.get("passed"):
                    tally["passed"] += 1
                for reason in check.get("reasons", []):
                    reasons[reason] += 1
        except (ValueError, TypeError, AttributeError, RecursionError) as error:
            # Finish the independent counts as before, then fail without
            # presenting partial field statistics as a complete report.
            field_error = error
    print("  readings:", len(timestamps), " of live photos:", models.total())
    print("  models:", dict(models))
    print("  finish:", dict(finishes))
    print("  kinds:", dict(kinds.most_common()))
    if field_error is not None:
        raise field_error
    for kind, tally in sorted(fields_by_kind.items()):
        print(f"  {kind}: stored fields {tally['fields']}, passed {share(tally['passed'], tally['fields'])}")
    print("  why not passed (a field can have several):", dict(reasons.most_common()))
    return timestamps


db = sqlite3.connect(f"{Path(CATALOG).resolve().as_uri()}?mode=ro", uri=True)
q = db.execute
q("BEGIN")

print("photo OCR check", datetime.datetime.now().astimezone().isoformat(timespec="seconds"))

print("\n== libraries (kind, reads text, people)")
for kind, texts, people in q("SELECT kind, texts, people FROM libraries ORDER BY kind"):
    print(f"  {kind}: texts={texts} people={people}")

# Every content object a live photo shows, with what local AI did to it. The
# split below follows Service.textProgress (internal/photos/textrouting.go)
# and inLocalAI (video.go), which give the 相册 window its counts.
objects = {}
for object_id, media_type, video, texts_on in q("""
SELECT o.id, o.media_type, EXISTS (SELECT 1 FROM videos v WHERE v.object_id = o.id),
  EXISTS (SELECT 1 FROM assets ta JOIN libraries tl ON tl.id = ta.library_id
          WHERE ta.object_id = o.id AND ta.trashed_at IS NULL AND tl.texts = 1)
FROM objects o WHERE EXISTS (SELECT 1 FROM assets a WHERE a.object_id = o.id AND a.trashed_at IS NULL)"""):
    objects[object_id] = {"type": media_type, "video": bool(video), "texts_on": bool(texts_on), "screenshot": False}
for object_id, name in q("SELECT object_id, name FROM assets WHERE trashed_at IS NULL"):
    if object_id in objects and SCREENSHOT.search(name):
        objects[object_id]["screenshot"] = True
embedded = {row[0] for row in q("SELECT object_id FROM embeddings WHERE derivation = ?", (EMBEDDING,))}
jobs = {
    row[0]: (row[1], row[2], row[3])
    for row in q("SELECT object_id, state, error_class, attempts FROM jobs WHERE derivation = ?", (OCR,))
}
scanned = {row[0] for row in q("SELECT object_id FROM scans WHERE derivation = ?", (OCR,))}

photos = {k: v for k, v in objects.items() if not v["video"]}
print("\n== photos local AI looks at (live content objects, not videos)")
print("  photos:", len(photos), " in a library that reads text:", sum(v["texts_on"] for v in photos.values()))
print("  with a vector:", share(len(embedded & photos.keys()), len(photos)))
routed = {k for k in photos if k in jobs or k in scanned}
print("  sent to have their text read:", share(len(routed), len(photos)))
state = collections.Counter()
for k in routed:
    job = jobs.get(k)
    state["read" if job is None else ("failed" if job[0] == "failed" else "queued")] += 1
print("  read:", state["read"], " queued:", state["queued"], " failed:", state["failed"])
running = sum(1 for k in routed if jobs.get(k, ("",))[0] == "running")
print("  of the queued, being read now:", running)
failures = collections.Counter((job[1] or "-", job[2]) for k, job in jobs.items() if job[0] == "failed" and k in photos)
for (error, attempts), count in failures.most_common():
    print(f"  failed: error_class={error} attempts={attempts}: {count}")
backlog = dict(
    q("SELECT derivation, COUNT(*) FROM jobs WHERE derivation <> ? AND state <> 'failed' GROUP BY derivation", (OCR,))
)
print("  other unfinished jobs by derivation:", backlog or "none")

print("\n== which photos were sent (by media type; screenshots by file name)")
sent = collections.Counter(photos[k]["type"] for k in routed)
for media_type, count in collections.Counter(v["type"] for v in photos.values()).most_common():
    print(f"  {media_type}: sent {share(sent[media_type], count)}")
shots = [k for k, v in photos.items() if v["screenshot"]]
print(
    "  named like a screenshot: sent",
    share(sum(1 for k in shots if k in routed), len(shots)),
    " with a vector:",
    sum(1 for k in shots if k in embedded),
)

print("\n== readings")
created_times = report_readings(q(
    "SELECT object_id, model, kind, finish, fields, checks, created_at FROM texts"
), photos)
print(
    "  corrections:",
    q("SELECT COUNT(*) FROM text_corrections").fetchone()[0],
    " changes:",
    q("SELECT COUNT(*) FROM text_changes").fetchone()[0],
)

db.close()

print("\n== time between stored OCR results (positive gaps under 15 min; includes idle time)")
# Go writes nanoseconds and Z, which Python 3.11 and later read.
times = sorted(datetime.datetime.fromisoformat(value) for value in created_times)
gaps = [(b - a).total_seconds() for a, b in itertools.pairwise(times) if 0 < (b - a).total_seconds() < 900]
if gaps:
    p90 = statistics.quantiles(gaps, n=10, method="inclusive")[-1] if len(gaps) > 1 else gaps[0]
    print(f"  gaps: {len(gaps)}, median {statistics.median(gaps):.0f} s, p90 {p90:.0f} s")
per_day = collections.Counter(t.astimezone().date().isoformat() for t in times)
for day, count in sorted(per_day.items()):
    print(f"  {day}: {count} read")

print("\n== AI slice since boot")
try:
    print(f"  up {float(Path('/proc/uptime').read_text().split()[0]) / 3600:.1f} h")
    for name in ("memory.max", "memory.peak", "memory.current"):
        print(f"  {name}: {(AI_SLICE / name).read_text().strip()}")
    print("  memory.events:", " ".join((AI_SLICE / "memory.events").read_text().split()))
except OSError as error:
    print("  unreadable:", error)
