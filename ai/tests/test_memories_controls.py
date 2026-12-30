"""P1-1's single exit on made-up photos and stories (no real photo, person or place)."""

import contextlib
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

DAY, BEFORE = date(2026, 6, 1), date(2026, 5, 31)


def photos(n=10, **fields):
    """n photos of 1 June 2024 at one place; p1 is of the day after and from 111 km further north."""
    out = [Photo(key=f"p{i}", library="L", taken_at=datetime(2024, 6, 1 + (i == 1), 10, i), lat=30.0 + (i == 1),
                 lon=120.0, **fields)
           for i in range(n)]
    return out, {p.key: p for p in out}


def story(ps, kind="event", key="event:1"):
    return {"kind": kind, "key": key, "picks": [p.key for p in ps], "cover": "p1"}


def drawer(what, value):
    return {"drawer": [mc.Drawer(what, value, DAY)]}


class GateTest(unittest.TestCase):
    def test_every_photo_rule_holds_on_every_surface_from_its_date_on(self):
        june2 = date(2024, 6, 2)
        for name, controls, reason, dated in (
                ("s7", {"blocked": frozenset({"p1"})}, "s7", False),
                ("hidden person", {"hidden_person_photos": frozenset({"p1"})}, "hidden_person", False),
                ("trash", {"trashed": {"p1": DAY}}, "trash", True),
                ("removed", {"removed": {"p1": DAY}}, "removed", True),
                ("drawer person", drawer("person", frozenset({"p1"})), "drawer", True),
                ("drawer dates", drawer("dates", (june2, june2)), "drawer", True),
                ("drawer place", drawer("place", (31.03, 120.0, 5.0)), "drawer", True)):
            ps, by_key = photos()
            shown = story(ps)
            without = dict(shown, picks=[key for key in shown["picks"] if key != "p1"], cover="p0",
                           controlled_out={reason: 1})
            for surface in mc.SURFACES:
                with self.subTest(rule=name, surface=surface):
                    c = mc.Controls(public_allowed=True, **controls)
                    self.assertEqual(mc.gate(shown, DAY, surface, c, by_key, hour=12), (without, None))
                    if dated:
                        self.assertEqual(mc.gate(shown, BEFORE, surface, c, by_key, hour=12),
                                         (dict(shown, controlled_out={}), None))
        # A place further than the drawer's distance stays; a face marked hidden takes its photo out without a list.
        self.assertIsNone(mc.Controls(**drawer("place", (31.03, 120.0, 3.0))).photo_out(ps[1], DAY))
        ps[2].faces = [Face(box=(0, 0, 80, 80), person="x", named=True, hidden=True)]
        self.assertEqual(mc.gate(story(ps), DAY, "app", mc.Controls(), by_key)[0]["controlled_out"],
                         {"hidden_person": 1})

    def test_story_rules_hold_on_every_surface_from_their_date_on(self):
        ps, by_key = photos()
        for name, controls, reason, dated in (
                ("hidden story", {"hidden_stories": {"event:1": DAY}}, "hidden_story", True),
                ("never this kind", {"never_kinds": {"event": DAY}}, "never_kind", True),
                ("drawer story", drawer("story", "event:1"), "drawer", True),
                ("memories off", {"memories_on": False}, "off", False),
                ("admin view", {"admin_view": True}, "off", False)):
            for surface in mc.SURFACES:
                with self.subTest(rule=name, surface=surface):
                    c = mc.Controls(public_allowed=True, **controls)
                    self.assertEqual(mc.gate(story(ps), DAY, surface, c, by_key, hour=12), (None, reason))
                    self.assertEqual(mc.gate(story(ps), BEFORE, surface, c, by_key, hour=12)[1],
                                     None if dated else reason)

    def test_a_story_needs_enough_photos_and_each_surface_has_its_own_limits(self):
        bare, faces = photos(), photos(faces=[Face(box=(0, 0, 100, 100))])
        six_left, five_left = ({f"p{i}": DAY for i in range(n)} for n in (4, 5))
        for surface, hour, kind, (ps, by_key), controls, reason in (
                ("app", None, "event", bare, {"removed": six_left}, None),
                ("app", None, "event", bare, {"removed": five_left}, "too_few_after_controls"),
                # A push goes out from 09:00 to 21:00 and never for a person.
                ("push", 8, "event", bare, {}, "quiet_hours"), ("push", 9, "event", bare, {}, None),
                ("push", 20, "event", bare, {}, None), ("push", 21, "event", bare, {}, "quiet_hours"),
                ("push", 20, "person", bare, {}, "push_kind"),
                # Public surfaces need the owner's leave and take no person story, nor a face from 05:00 to 10:00.
                ("eink", 3, "event", bare, {}, "not_public"),
                ("eink", 3, "event", bare, {"public_allowed": True}, None),
                ("companion", 15, "person", bare, {"public_allowed": True}, "public_kind"),
                ("eink", 4, "event", faces, {"public_allowed": True}, None),
                ("eink", 5, "event", faces, {"public_allowed": True}, "too_few_after_controls"),
                ("companion", 9, "event", faces, {"public_allowed": True}, "too_few_after_controls"),
                ("companion", 10, "event", faces, {"public_allowed": True}, None)):
            with self.subTest(surface=surface, hour=hour, kind=kind):
                self.assertEqual(mc.gate(story(ps, kind=kind), DAY, surface, mc.Controls(**controls), by_key,
                                         hour=hour)[1], reason)

    def test_two_pushes_a_week_three_days_apart(self):
        budget = mc.PushBudget()
        sent = [i for i in range(14) if budget.allows(DAY + timedelta(days=i))
                and not budget.spend(DAY + timedelta(days=i))]
        self.assertEqual(sent, [0, 3, 7, 10])

    def test_a_shown_story_is_withdrawn_once_deletes_leave_too_few(self):
        ps, by_key = photos(7)
        log = [{"day": "2026-05-01", "kind": "event", "key": "event:1", "picks": [p.key for p in ps]}]
        c = mc.Controls(trashed={"p0": BEFORE, "p1": DAY})
        self.assertEqual(mc.withdrawn(log, c, BEFORE, by_key), [])
        self.assertEqual([(w["key"], w["shown"], w["left"]) for w in mc.withdrawn(log, c, DAY, by_key)],
                         [("event:1", "2026-05-01", 5)])


class CheckerTest(unittest.TestCase):
    def test_every_rule_is_found_by_name_from_its_first_day(self):
        ps, _ = photos()
        ps[2].faces = [Face(box=(0, 0, 9, 9), hidden=True)]
        ps[3].signals["document"] = 0.72
        ps += [Photo(key="Screen_Shot 1.jpg", library="L", taken_at=ps[0].taken_at),
               Photo(key="note.PNG", library="L", taken_at=None),
               # The type says what a key without a file's name is, and is right where the two differ.
               Photo(key="camroll:u/1", library="L", taken_at=None, media_type="image/png"),
               Photo(key="camroll:u/2.png", library="L", taken_at=None, media_type="image/jpeg")]
        c = mc.Controls(hidden_person_photos=frozenset({"p0"}), trashed={"p4": DAY}, removed={"p5": DAY},
                        hidden_stories={"event:1": DAY}, never_kinds={"event": DAY},
                        drawer=[mc.Drawer("person", frozenset({"p6"}), DAY), mc.Drawer("story", "event:1", DAY),
                                mc.Drawer("place", (30.0, 120.0, 1.0), DAY),
                                mc.Drawer("dates", (date(2024, 6, 1),) * 2, DAY)])
        check = mc.Check(ps, c, blocked={"p7"}, doc_line=0.72)
        shown = {"eink": [dict(story(ps), picks=[p.key for p in ps] + ["x1"])]}
        always = {"S7": 1, "S3 document": 1, "S3 screenshot": 3, "hidden person": 2, "other library": 1}
        dated = {"trash": 1, "removed": 1, "hidden story": 1, "never kind": 1, "drawer person": 1, "drawer story": 1,
                 "drawer place": 9, "drawer dates": 10}
        self.assertEqual(check.broken(shown, BEFORE), {("eink", rule): n for rule, n in always.items()})
        self.assertEqual(check.broken(shown, DAY), {("eink", rule): n for rule, n in {**always, **dated}.items()})
        self.assertEqual(check.rules(), {*always, *dated} - {"other library"})
        self.assertEqual(mc.Check(ps, mc.Controls(memories_on=False)).broken(shown, DAY),
                         {("eink", "memories off"): 1, ("eink", "hidden person"): 1, ("eink", "other library"): 1})


def library_with_something_for_every_filter():
    """Two years of days with eight photos each; in every fourth day all are documents, in every
    fifth all are S7's: (photos, S7's keys)."""
    rng = np.random.default_rng(1)
    out, blocked = [], set()
    for year in (2023, 2024):
        for n, day in enumerate(range(0, 360, 9)):
            for i in range(8):
                v = rng.normal(size=8)
                out.append(Photo(key=f"{year}-{day}-{i}.jpg", library="L", vector=v / np.linalg.norm(v),
                                 lat=30.0 + day / 1000, lon=120.0,
                                 taken_at=datetime(year, 1, 1, 10) + timedelta(days=day, minutes=7 * i),
                                 signals={"document": 0.9 if n % 4 == 0 else 0.1}))
                if n % 5 == 0:
                    blocked.add(out[-1].key)
    return out, blocked


def forgetting(method, field, empty):
    """The controls with `method` blind to one of their fields."""
    real = getattr(mc.Controls, method)
    return mock.patch.object(mc.Controls, method,
                             lambda self, thing, today: real(dataclasses.replace(self, **{field: empty}), thing, today))


class AuditTest(unittest.TestCase):
    """A year through all surfaces. The check calls none of the code it checks: break that
    code, and the audit has to say so."""

    def audit(self, change=lambda library, blocked: None, **options):
        library, blocked = library_with_something_for_every_filter()
        change(library, blocked)
        return mc.audit({"L": library}, dict(select.WEIGHTS), {}, {}, blocked, s3=0.72, **options)["overall"]

    def test_the_real_filters_pass_and_every_rule_had_something_to_stop(self):
        ruled = {"max_cos": 0.95, "scene_gap": 1.5, "shared_days": 7, "phash_bits": None, "burst": (15, 0.91)}
        for overall in (self.audit(rules=ruled), self.audit()):
            self.assertEqual((overall["violations"], overall["problems"]), (0, []))
            self.assertGreater(overall["surfaces"]["app"], 0)
            self.assertTrue(0 < overall["surfaces"]["push"] <= 2 * 53)
        self.assertLessEqual({"S7", "S3 document", "trash", "hidden person", "never kind"}, set(overall["unfiltered"]))
        # A rule that only the yearly review tests is tested; one that nothing tests is named.
        self.assertNotIn("drawer place", overall["unfiltered"])
        self.assertIn("drawer place", overall["unfiltered_recap"])
        self.assertEqual(overall["rules_with_nothing_to_stop"], ["removed"])
        self.assertTrue(mc.untested(overall).endswith(": removed"))
        self.assertIsNone(mc.untested({"rules_with_nothing_to_stop": []}))

    def test_a_filter_that_does_not_do_its_work_is_caught(self):
        for rule, broken in (
                ("S3 document",
                 [mock.patch.object(mc.pipeline, "drop_s3", side_effect=lambda photos, _line: (photos, {}))]),
                ("S7", [mock.patch.object(mc.pipeline, "drop_blocked", side_effect=lambda photos, _blocked: photos),
                        forgetting("photo_out", "blocked", frozenset())]),
                ("trash", [forgetting("photo_out", "trashed", {})]),
                ("hidden person", [forgetting("photo_out", "hidden_person_photos", frozenset())]),
                ("never kind", [forgetting("story_out", "never_kinds", {})])):
            with self.subTest(rule=rule), contextlib.ExitStack() as stack:
                for patch in broken:
                    stack.enter_context(patch)
                overall = self.audit()
                self.assertEqual({name.split("/", 1)[1] for name in overall["violations_by_kind"]}, {rule})
                self.assertIn("violations", overall["problems"][0])

    def test_what_could_not_be_checked_fails_the_audit(self):
        def lose_scores(library, blocked):
            library[0].signals["document"], library[1].signals["document"] = None, float("nan")
            blocked.add("another-key-format")

        overall = self.audit(lose_scores)
        self.assertEqual((overall["no_document_score"], overall["s7_keys_without_photo"], len(overall["problems"])),
                         (2, 1, 2))

    def test_a_library_without_capture_times_is_listed_and_the_others_still_run(self):
        dated, undated = photos()[0], [Photo(key="q", library="M", taken_at=None)]
        report = mc.audit({"L": dated, "M": undated}, dict(select.WEIGHTS), {}, {})
        self.assertEqual((report["no_dates"], list(report["users"]), report["overall"]["problems"]), (["M"], ["L"], []))
        self.assertEqual(mc.audit({"M": undated}, dict(select.WEIGHTS), {}, {})["overall"]["problems"],
                         ["no library could be simulated"])


if __name__ == "__main__":
    unittest.main()
