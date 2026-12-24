"""P1-1's single exit on made-up photos and stories (no real photo, person or place)."""

import dataclasses
import unittest
from datetime import date, datetime, timedelta
from unittest import mock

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

    def test_too_few_photos_left_drops_the_story_and_the_rest_says_what_was_taken_out(self):
        five_out = mc.Controls(removed={f"p{i}": DAY for i in range(5)})
        self.assertIsNone(self.shown(five_out))  # 5 left, an event needs 6
        two_out = mc.Controls(removed={"p0": DAY, "p1": DAY})
        out = self.shown(two_out)
        self.assertEqual(out["cover"], "p2")
        self.assertEqual(sum(out["controlled_out"].values()), 2)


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
    def test_every_rule_is_found_by_name_from_its_first_day(self):
        ps = photos()
        ps[1].faces = [Face(box=(0, 0, 9, 9), hidden=True)]
        ps[2].signals["document"] = 0.9
        ps.append(Photo(key="Screen_Shot 1.jpg", library="L", taken_at=ps[0].taken_at))
        ps.append(Photo(key="note.PNG", library="L", taken_at=ps[0].taken_at))
        ps[-1].lat = ps[-1].lon = ps[-2].lat = ps[-2].lon = None
        c = mc.Controls(hidden_person_photos=frozenset({"p0"}), trashed={"p3": DAY}, removed={"p4": DAY},
                        hidden_stories={"event:1": DAY}, never_kinds={"event": DAY},
                        drawer=[mc.Drawer("person", frozenset({"p5"}), DAY), mc.Drawer("story", "event:1", DAY),
                                mc.Drawer("place", (30.0, 120.0, 1.0), DAY),
                                mc.Drawer("dates", (date(2024, 6, 1), date(2024, 6, 1)), DAY)])
        check = mc.Check(ps, c, blocked={"p6"}, doc_line=0.72)
        shown = {"eink": [dict(story(ps), picks=[p.key for p in ps] + ["x1"])]}
        always = {"S7": 1, "S3 document": 1, "S3 screenshot": 2, "hidden person": 2, "other library": 1}
        self.assertEqual(check.broken(shown, DAY - timedelta(days=1)), {("eink", k): n for k, n in always.items()})
        dated = {"trash": 1, "removed": 1, "hidden story": 1, "never kind": 1, "drawer person": 1, "drawer story": 1,
                 "drawer place": 10, "drawer dates": 12}
        self.assertEqual(check.broken(shown, DAY), {("eink", k): n for k, n in {**always, **dated}.items()})
        self.assertEqual(check.rules(), {*always, *dated} - {"other library"})
        self.assertEqual(mc.Check(ps, mc.Controls(memories_on=False)).broken(shown, DAY),
                         {("eink", "memories off"): 1, ("eink", "hidden person"): 1, ("eink", "other library"): 1})


    def test_the_type_says_what_a_key_without_a_file_name_is(self):
        ps = [Photo(key=f"camroll:1_N01/{n}", library="L", taken_at=None, media_type=kind)
              for n, kind in ((1, "image/png"), (2, "image/jpeg"), (3, None))]
        check = mc.Check(ps, mc.Controls(), doc_line=0.72)
        self.assertEqual([bool(check.out[p.key]) for p in ps], [True, False, False])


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
        ruled = mc.simulate(library, dict(select.WEIGHTS), [], [], start, controls=mc.inject(library, start), rules=rules)
        self.assertEqual(ruled["violations"], {})
        self.assertGreater(result["surfaces"].get("app", 0), 0)
        self.assertGreater(result["surfaces"].get("push", 0), 0)
        self.assertLessEqual(result["surfaces"].get("push", 0), 2 * 53)


def library_with_something_for_every_filter():
    """Two years of days with eight photos each; in every fourth day all are documents, in every
    fifth all are S7's: (photos, S7's keys)."""
    rng = np.random.default_rng(1)
    out, blocked = [], set()
    for year in (2023, 2024):
        for n, day in enumerate(range(0, 360, 9)):
            for i in range(8):
                v = rng.normal(size=8)
                p = Photo(key=f"{year}-{day}-{i}.jpg", library="L", vector=v / np.linalg.norm(v),
                          taken_at=datetime(year, 1, 1, 10) + timedelta(days=day, minutes=7 * i),
                          signals={"document": 0.9 if n % 4 == 0 else 0.1})
                p.lat, p.lon = 30.0 + day / 1000, 120.0
                out.append(p)
                if n % 5 == 0:
                    blocked.add(p.key)
    return out, blocked


class BrokenFilterTest(unittest.TestCase):
    """The audit's check calls none of the code it checks: break that code, and the audit has to say so."""

    def audit(self, change=None):
        library, blocked = library_with_something_for_every_filter()
        if change:
            change(library, blocked)
        return mc.audit({"L": library}, dict(select.WEIGHTS), {}, {}, blocked, s3=0.72)["overall"]

    def broken_rules(self, overall):
        return {rule.split("/", 1)[1] for rule in overall["violations_by_kind"]}

    def test_the_real_filters_pass_and_every_rule_had_something_to_stop(self):
        overall = self.audit()
        self.assertEqual((overall["violations"], overall["problems"]), (0, []))
        self.assertGreater(overall["app_stories_with_controls"], 0)
        for rule in ("S7", "S3 document", "trash", "hidden person", "never kind"):
            self.assertGreater(overall["unfiltered"].get(rule, 0), 0, rule)
        # A rule that only the yearly review tests is tested; one that nothing tests is named.
        self.assertNotIn("drawer place", overall["unfiltered"])
        self.assertGreater(overall["unfiltered_recap"].get("drawer place", 0), 0)
        self.assertNotIn("drawer place", overall["rules_with_nothing_to_stop"])
        self.assertEqual(overall["rules_with_nothing_to_stop"], ["removed"])
        self.assertTrue(mc.untested(overall).endswith(": removed"))
        self.assertIsNone(mc.untested({"rules_with_nothing_to_stop": []}))

    def test_a_document_filter_that_drops_nothing_is_caught(self):
        with mock.patch.object(mc.pipeline, "drop_s3", side_effect=lambda photos, _line: (photos, {})):
            overall = self.audit()
        self.assertEqual(self.broken_rules(overall), {"S3 document"})
        self.assertIn("violations", overall["problems"][0])

    def test_a_blocked_list_that_is_not_applied_is_caught(self):
        real = mc.Controls.photo_out
        with mock.patch.object(mc.pipeline, "drop_blocked", side_effect=lambda photos, _blocked: photos), \
                mock.patch.object(mc.Controls, "photo_out", lambda self, photo, today: real(
                    dataclasses.replace(self, blocked=frozenset()), photo, today)):
            self.assertEqual(self.broken_rules(self.audit()), {"S7"})

    def test_a_gate_that_forgets_the_trash_or_hidden_people_is_caught(self):
        real = mc.Controls.photo_out
        for field, empty, rule in (("trashed", {}, "trash"), ("hidden_person_photos", frozenset(), "hidden person")):
            with self.subTest(rule=rule), mock.patch.object(
                    mc.Controls, "photo_out",
                    lambda self, photo, today, f=field, e=empty: real(dataclasses.replace(self, **{f: e}), photo, today)):
                self.assertEqual(self.broken_rules(self.audit()), {rule})

    def test_a_gate_that_forgets_never_this_kind_is_caught(self):
        real = mc.Controls.story_out
        with mock.patch.object(mc.Controls, "story_out", lambda self, story, today: real(
                dataclasses.replace(self, never_kinds={}), story, today)):
            self.assertEqual(self.broken_rules(self.audit()), {"never kind"})

    def test_what_could_not_be_checked_fails_the_audit(self):
        def lose_scores(library, blocked):
            library[0].signals["document"], library[1].signals["document"] = None, float("nan")
            blocked.add("another-key-format")

        overall = self.audit(lose_scores)
        self.assertEqual((overall["no_document_score"], overall["s7_keys_without_photo"]), (2, 1))
        self.assertEqual(len(overall["problems"]), 2)
        nothing = mc.audit({"M": [Photo(key="q", library="M", taken_at=None)]}, dict(select.WEIGHTS), {}, {})
        self.assertEqual(nothing["overall"]["problems"], ["no library could be simulated"])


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
