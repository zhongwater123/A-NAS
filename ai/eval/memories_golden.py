"""Writes what B's album-memories code gives on fixed inputs, for the Go tests (development only).

The product computes stories in the photo service in Go (D3); this experiment
measures the Python. As eval.matcher_golden does for the object matcher, this
writes the Python's answers on a fixed set of inputs, so that a Go test can
check that both agree: S1's Laplacian and exposure on a small picture, S2's
stacks, S3's screenshot rule and reasons, S4's closed-eye share, S5's distance
and nearest place, G1's template titles and G4's checks.

    python -m eval.memories_golden

It writes ai/eval/testdata/memories_golden.json; the test fails when the file
is out of date.
"""

import json
import os
from datetime import date, datetime, timedelta

import numpy as np

from eval import memories_signals as signals, memories_titles as titles
from eval.memories_titles import KeyPhoto, StoryFacts
from eval.memories_types import Face, Photo

GOLDEN = os.path.join(os.path.dirname(os.path.abspath(__file__)), "testdata", "memories_golden.json")


def unit(*values):
    vector = np.asarray(values, dtype=np.float64)
    return vector / np.linalg.norm(vector)


def s1_cases():
    picture = (np.arange(64, dtype=np.float64).reshape(8, 8) * 37) % 256
    return {"picture": picture.astype(int).tolist(),
            "laplacian": signals.laplacian(picture).astype(int).tolist(),
            "sharpness": signals.sharpness(picture), "sharpness_tiles": signals.tile_sharpness(picture, grid=2),
            "exposure": signals.exposure(picture)}


def s2_cases():
    start = datetime(2024, 1, 1, 12)
    rows = [("a", 0, (1, 0, 0)), ("b", 2, (1, 0.1, 0)), ("c", 4, (1, 0.15, 0)), ("d", 30, (1, 0.1, 0)),
            ("e", 31, (0, 1, 0)), ("f", 32, (0, 1, 0.05))]
    photos = [Photo(key=k, library="lib", taken_at=start + timedelta(seconds=s), vector=unit(*v)) for k, s, v in rows]
    return {"photos": [{"key": k, "seconds": s, "vector": unit(*v).tolist()} for k, s, v in rows],
            "window_seconds": 10, "cosine": 0.95,
            "stacks": signals.stacks(photos, timedelta(seconds=10), 0.95)}


def s3_cases():
    when = "2024-01-01T00:00:00"
    rule = [("Screenshot_2024.png", "image/png", when, 1080, 2400), ("IMG_1.PNG", "image/png", None, 800, 600),
            ("a.jpg", "image/jpeg", None, 1080, 2400), ("a.jpg", "image/jpeg", when, 1080, 2400),
            ("a.jpg", "image/jpeg", None, 3000, 4000), ("微信截图_1.jpg", "image/jpeg", when, 1000, 1000)]
    reasons = [(0.9, 0.7, "invoice", True), (0.9, 0.7, "plain", True), (0.5, 0.7, None, True), (None, 0.7, "plain", False)]
    return {"screenshot": [{"name": n, "media_type": m, "taken_at": t, "width": w, "height": h,
                            "screenshot": signals.screenshot(n, m, t, w, h)} for n, m, t, w, h in rule],
            "reason": [{"document": d, "line": line, "ocr_kind": k, "screenshot": s, "reason": signals.s3_reason(d, line, k, s)}
                       for d, line, k, s in reasons],
            "document_queries": signals.document_queries()}


def s4_cases():
    faces = [Face(box=(0, 0, 80, 80), blink=0.8), Face(box=(0, 0, 80, 80), blink=0.1), Face(box=(0, 0, 30, 30), blink=0.9),
             Face(box=(0, 0, 90, 90), blink=None), Face(box=(0, 0, 90, 90), blink=0.9, kind="cat")]
    return {"faces": [{"width": f.box[2], "blink": f.blink, "kind": f.kind} for f in faces], "result": signals.s4(faces)}


def s5_cases():
    places = [signals.Place(9990001, "Qingshi", 20.22222, 140.45806, "CN", "23", ""),
              signals.Place(9990002, "Bailu", 19.29365, 139.16142, "CN", "02", "")]
    index = signals.PlaceIndex(places)
    points = [(20.23, 140.47), (19.3, 139.2), (0.0, 0.0)]
    return {"places": [{"id": p.id, "lat": p.lat, "lon": p.lon} for p in places],
            "haversine_km": signals.haversine_km(20.22222, 140.45806, 19.29365, 139.16142),
            "nearest": [{"lat": lat, "lon": lon, "place": signals.s5(index, lat, lon)["place"]} for lat, lon in points]}


def story_cases():
    today = date(2026, 11, 12)

    def facts(kind, key, start, end, **fields):
        return StoryFacts(kind=kind, key=key, today=today, start=start, end=end, photos=10, **fields)

    day = (datetime(2023, 5, 3, 10), datetime(2023, 5, 3, 18))
    return [
        facts("on_this_day", "on_this_day:05-03:2023", *day, people=[("小明", 6)]),
        facts("event", "event:2023-05-03T10:00", *day, people=[("小明", 6), ("奶奶", 5)]),
        facts("event", "event:2023-05-03T11:00", *day, cities=[("白鹭", 9)], located=9, home_cities=frozenset({"青石"})),
        facts("event", "event:2023-05-03T12:00", *day, cities=[("青石", 9)], located=9, home_cities=frozenset({"青石"})),
        facts("person_recent", "person_recent:小明:2026-3", datetime(2026, 8, 20), datetime(2026, 11, 1), subjects=["小明"]),
        facts("person_together", "person_together:小明+小红:2023", *day, subjects=["小明", "小红"]),
        facts("person_years", "person_years:小明", datetime(2019, 1, 1), datetime(2025, 6, 1), subjects=["小明"]),
        facts("theme", "theme:snow:2023", datetime(2023, 1, 5), datetime(2023, 2, 20), label="雪"),
        facts("trip", "trip:2023-05-01", datetime(2023, 5, 1), datetime(2023, 5, 4), days=4, destinations=["白鹭", "云溪"]),
        facts("trip", "trip:2023-06-01", datetime(2023, 6, 1), datetime(2023, 6, 3), days=3),
    ]


def facts_json(story):
    return {"kind": story.kind, "key": story.key, "today": story.today.isoformat(), "start": story.start.isoformat(),
            "end": story.end.isoformat(), "photos": story.photos, "people": story.people, "cities": story.cities,
            "provinces": story.provinces, "located": story.located, "home_cities": sorted(story.home_cities),
            "label": story.label, "subjects": story.subjects, "destinations": story.destinations, "days": story.days}


def g1_cases():
    return [{"facts": facts_json(s), "title": list(titles.template_title(s))} for s in story_cases()]


def g4_cases():
    story = story_cases()[1]
    keys = [KeyPhoto("p1", "k1", datetime(2023, 5, 3, 10), 0.9), KeyPhoto("p2", "k2", datetime(2023, 5, 3, 12), 0.7)]
    good = {"title": "小明和奶奶放风筝", "subtitle": "10 张",
            "segments": [{"photos": ["p1"], "line": "一早出门", "weight": 6}, {"photos": ["p2"], "line": "风筝飞起来了", "weight": 3}]}
    plans = [good,
             {**good, "subtitle": "和老张去青石"},
             {**good, "subtitle": "七个人 · 12 张"},
             {**good, "segments": [{"photos": ["p1", "p1"], "line": "x", "weight": 0}]},
             {**good, "subtitle": "4111 1111 1111 1111"}]
    library, places = ["小明", "奶奶", "老张"], ["白鹭", "青石"]
    return {"facts": facts_json(story), "library_names": library, "place_names": places,
            "key_photos": [p.ref for p in keys],
            "plans": [{"plan": plan, "problems": titles.validate(plan, story, keys, set(library), set(places))} for plan in plans]}


def golden():
    return {"s1": s1_cases(), "s2": s2_cases(), "s3": s3_cases(), "s4": s4_cases(), "s5": s5_cases(),
            "g1": g1_cases(), "g4": g4_cases()}


def render():
    return json.dumps(golden(), ensure_ascii=False, indent=1, sort_keys=True) + "\n"


def main():
    os.makedirs(os.path.dirname(GOLDEN), exist_ok=True)
    with open(GOLDEN, "w", encoding="utf-8", newline="\n") as file:
        file.write(render())
    print(f"wrote {GOLDEN}")


if __name__ == "__main__":
    main()
