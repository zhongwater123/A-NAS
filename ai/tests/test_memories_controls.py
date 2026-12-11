"""P1-1's single exit on made-up photos and stories (no real photo, person or place)."""

import unittest
from datetime import date, datetime, timedelta

try:
    import numpy as np
    import PIL  # noqa: F401
except ImportError:  # make ai-test runs on the standard library; the evaluation needs these
    raise unittest.SkipTest("the evaluation needs NumPy and Pillow") from None

from eval import memories_controls as mc, memories_select as select
from eval.memories_types import Face, Photo

DAY = date(2026, 6, 1)


def photos(n=10, year=2024, lat=30.0, lon=120.0, faces=False):
    rng = np.random.default_rng(n)
    out = []
    for i in range(n):
        v = rng.normal(size=8)
        p = Photo(key=f"p{i}", library="L", taken_at=datetime(year, 6, 1, 10, i), vector=v / np.linalg.norm(v))
        p.lat, p.lon = lat, lon
        if faces:
            p.faces = [Face(box=(0, 0, 100, 100))]
        out.append(p)
    return out


def story(ps, kind="event", key="event:1"):
    return {"kind": kind, "key": key, "picks": [p.key for p in ps], "cover": ps[0].key, "candidates": len(ps)}


class PhotoRulesTest(unittest.TestCase):
    def setUp(self):
        self.ps = photos()
        self.by_key = {p.key: p for p in self.ps}
        self.s = story(self.ps)

    def shown(self, controls, surface="app", today=DAY, hour=12):
        controls.public_allowed = True
        out, _ = mc.gate(self.s, today, surface, controls, self.by_key, hour=hour)
        return out

    def test_every_photo_rule_holds_on_every_surface_from_its_date_on(self):
        rules = {
            "s7": mc.Controls(blocked=frozenset({"p1"})),
            "hidden_person": mc.Controls(hidden_person_photos=frozenset({"p1"})),
            "trash": mc.Controls(trashed={"p1": DAY}),
            "removed": mc.Controls(removed={"p1": DAY}),
            "drawer person": mc.Controls(drawer=[mc.Drawer("person", frozenset({"p1"}), DAY)]),
        }
        for name, controls in rules.items():
            for surface in mc.SURFACES:
                with self.subTest(rule=name, surface=surface):
                    out = self.shown(controls, surface)
                    if out is not None:
                        self.assertNotIn("p1", out["picks"])
                        self.assertNotEqual(out["cover"], "p1")
        before = self.shown(mc.Controls(trashed={"p1": DAY + timedelta(days=1)}))
        self.assertIn("p1", before["picks"])

    def test_a_face_marked_hidden_takes_the_photo_out_without_a_list(self):
        self.ps[2].faces = [Face(box=(0, 0, 80, 80), person="x", named=True, hidden=True)]
        self.assertNotIn("p2", self.shown(mc.Controls())["picks"])

    def test_drawer_dates_and_place(self):
        dates = mc.Controls(drawer=[mc.Drawer("dates", (date(2024, 6, 1), date(2024, 6, 1)), DAY)])
        self.assertIsNone(self.shown(dates))  # every photo is in the drawer
        place = mc.Controls(drawer=[mc.Drawer("place", (30.01, 120.0, 5.0), DAY)])
        self.assertIsNone(self.shown(place))
        far = mc.Controls(drawer=[mc.Drawer("place", (31.0, 120.0, 5.0), DAY)])
        self.assertIsNotNone(self.shown(far))

    def test_too_few_photos_left_drops_the_story_and_why_says_what_was_taken_out(self):
        five_out = mc.Controls(removed={f"p{i}": DAY for i in range(5)})
        self.assertIsNone(self.shown(five_out))  # 5 left, an event needs 6
        two_out = mc.Controls(removed={"p0": DAY, "p1": DAY})
        out = self.shown(two_out)
        self.assertEqual(out["cover"], "p2")
        self.assertIn("2 年前", out["why"])
        self.assertIn("去掉了 2 张", out["why"])


class StoryRulesTest(unittest.TestCase):
    def setUp(self):
        self.ps = photos()
        self.by_key = {p.key: p for p in self.ps}

    def test_story_rules_hold_on_every_surface(self):
        s = story(self.ps)
        cases = {
            "hidden story": mc.Controls(hidden_stories={"event:1": DAY}),
            "never kind": mc.Controls(never_kinds={"event": DAY}),
            "drawer story": mc.Controls(drawer=[mc.Drawer("story", "event:1", DAY)]),
            "memories off": mc.Controls(memories_on=False),
            "admin view": mc.Controls(admin_view=True),
        }
        for name, controls in cases.items():
            controls.public_allowed = True
            for surface in mc.SURFACES:
                with self.subTest(rule=name, surface=surface):
                    self.assertEqual(mc.gate(s, DAY, surface, controls, self.by_key, hour=12)[0], None)

    def test_push_hours_kinds_and_budget(self):
        s = story(self.ps)
        c = mc.Controls()
        self.assertEqual(mc.gate(s, DAY, "push", c, self.by_key, hour=22)[1], "quiet_hours")
        self.assertEqual(mc.gate(s, DAY, "push", c, self.by_key, hour=7)[1], "quiet_hours")
        self.assertIsNotNone(mc.gate(s, DAY, "push", c, self.by_key, hour=20)[0])
        person = story(self.ps, kind="person", key="person:a")
        self.assertEqual(mc.gate(person, DAY, "push", c, self.by_key, hour=20)[1], "push_kind")
        budget = mc.PushBudget()
        sent = [d for d in (DAY + timedelta(days=i) for i in range(14)) if budget.allows(d) and not budget.spend(d)]
        self.assertEqual([(d - DAY).days for d in sent], [0, 3, 7, 10])

    def test_public_surfaces_need_the_owners_leave_and_skip_people_and_morning_faces(self):
        s = story(self.ps)
        self.assertEqual(mc.gate(s, DAY, "eink", mc.Controls(), self.by_key, hour=3)[1], "not_public")
        allowed = mc.Controls(public_allowed=True)
        self.assertIsNotNone(mc.gate(s, DAY, "eink", allowed, self.by_key, hour=3)[0])
        person = story(self.ps, kind="person", key="person:a")
        self.assertEqual(mc.gate(person, DAY, "companion", allowed, self.by_key, hour=15)[1], "public_kind")
        faces = photos(faces=True)
        fk = {p.key: p for p in faces}
        self.assertEqual(mc.gate(story(faces), DAY, "eink", allowed, fk, hour=7)[1], "too_few_after_controls")
        self.assertIsNotNone(mc.gate(story(faces), DAY, "eink", allowed, fk, hour=15)[0])


class WithdrawTest(unittest.TestCase):
    def test_a_shown_story_is_withdrawn_once_deletes_leave_too_few(self):
        ps = photos(7)
        by_key = {p.key: p for p in ps}
        log = [{"day": "2026-05-01", "kind": "event", "key": "event:1", "picks": [p.key for p in ps]}]
        c = mc.Controls(trashed={"p0": DAY, "p1": DAY})
        self.assertEqual(mc.withdrawn(log, c, DAY - timedelta(days=1), by_key), [])
        self.assertEqual([w["left"] for w in mc.withdrawn(log, c, DAY, by_key)], [5])


class CheckerTest(unittest.TestCase):
    def test_a_surface_that_skips_the_gate_is_caught(self):
        ps = photos()
        by_key = {p.key: p for p in ps}
        c = mc.Controls(trashed={"p3": DAY}, hidden_stories={"event:1": DAY})
        bad = mc.appearances({"eink": [story(ps)]}, c, by_key, DAY)
        self.assertEqual(bad, {("eink", "story"): 1, ("eink", "photo"): 1})

    def test_the_audit_catches_other_libraries_and_photos_left_out_for_good(self):
        ps = photos()
        stranger = Photo(key="x1", library="M", taken_at=ps[0].taken_at)
        by_key = {p.key: p for p in [*ps, stranger]}
        shown = {"app": [dict(story(ps), picks=["p1", "p2", "x1"])]}
        bad = mc.left_out_check(shown, by_key, "L", {"p2": "S3 png"})
        self.assertEqual(bad, {("app", "S3 png"): 1, ("app", "other library"): 1})


class YearTest(unittest.TestCase):
    def test_a_year_through_all_surfaces_shows_nothing_the_controls_cover(self):
        library = []
        rng = np.random.default_rng(0)
        for year in (2022, 2023, 2024):
            for day in range(0, 360, 9):
                for i in range(8):
                    v = rng.normal(size=8)
                    p = Photo(key=f"{year}-{day}-{i}", library="L",
                              taken_at=datetime(year, 1, 1, 10) + timedelta(days=day, minutes=7 * i),
                              vector=v / np.linalg.norm(v))
                    p.lat, p.lon = 30.0 + day / 1000, 120.0
                    library.append(p)
        start = date(2025, 1, 1)
        controls = mc.inject(library, start)
        result = mc.simulate(library, dict(select.WEIGHTS), [], [], start, controls=controls)
        self.assertEqual(result["violations"], {})
        rules = {"max_cos": 0.95, "scene_gap": 1.5, "shared_days": 7, "phash_bits": None, "burst": (15, 0.91)}
        left_out, rest = library[0], library[1:]  # the filters take it out before the year starts
        ruled = mc.simulate(rest, dict(select.WEIGHTS), [], [], start, controls=mc.inject(rest, start), rules=rules,
                            never={left_out.key: "S7 blocked"})
        self.assertEqual(ruled["violations"], {})
        self.assertGreater(result["surfaces"].get("app", 0), 0)
        self.assertGreater(result["surfaces"].get("push", 0), 0)
        self.assertLessEqual(result["surfaces"].get("push", 0), 2 * 53)


class AuditTest(unittest.TestCase):
    def test_a_library_without_capture_times_is_listed_and_the_others_still_run(self):
        dated = photos(10, year=2024)
        undated = [Photo(key=f"q{i}", library="M", taken_at=None) for i in range(3)]
        report = mc.audit({"L": dated, "M": undated}, dict(select.WEIGHTS), {}, {})
        self.assertEqual(report["no_dates"], ["M"])
        self.assertEqual(list(report["users"]), ["L"])
        self.assertIn("violations", report["overall"])


if __name__ == "__main__":
    unittest.main()
