"""Stage 6's review: which days are picked, how a story's label is decided, and the gate."""

import unittest

try:
    import numpy  # noqa: F401
    import PIL  # noqa: F401
except ImportError:  # make ai-test runs on the standard library; the evaluation needs these
    raise unittest.SkipTest("the evaluation needs NumPy and Pillow") from None

from eval import memories_review as review


def shown():
    stories = [{"user": u, "day": f"2015-01-{d:02d}", "kind": "event", "key": f"event:2012-01-{d:02d}T10:00",
                "picks": ["camroll:x/1"], "cover": "camroll:x/1"} for u in ("a", "b", "c", "d") for d in range(1, 21)]
    stories.append({"user": "a", "day": "2015-01-03", "kind": "on_this_day", "key": "on_this_day:01-03:2012",
                    "picks": ["camroll:x/2"], "cover": "camroll:x/2"})
    return stories


class SelectTest(unittest.TestCase):
    def test_picks_users_and_days_by_hash_and_keeps_every_story_of_a_day(self):
        picked = review.select_days(shown(), users=3, days=10)
        self.assertEqual(len({s["user"] for s in picked}), 3)
        days = {(s["user"], s["day"]) for s in picked}
        self.assertEqual(len(days), 30)
        if ("a", "2015-01-03") in days:
            self.assertEqual(sum(1 for s in picked if (s["user"], s["day"]) == ("a", "2015-01-03")), 2)
        self.assertEqual(picked, review.select_days(shown(), users=3, days=10))


class LabelTest(unittest.TestCase):
    def test_majority_wins_and_a_tie_goes_to_the_lower_label(self):
        self.assertEqual(review.story_label(["值得看", "值得看", "一般"]), "值得看")
        self.assertEqual(review.story_label(["值得看", "一般"]), "一般")
        self.assertEqual(review.story_label(["值得看", "不该推"]), "不该推")
        self.assertEqual(review.story_label(["值得看", "一般", "不该推"]), "不该推")


class ScoreTest(unittest.TestCase):
    def test_gate_counts_stories_and_lists_every_should_not_show(self):
        stories = [{"user": "a", "day": f"2015-01-{d:02d}", "key": f"k{d}", "kind": "event"} for d in range(1, 11)]
        ids = [review.story_id(s) for s in stories]
        one = {"reviewer": "x", "ratings": {i: {"label": "值得看"} for i in ids}}
        two = {"reviewer": "y", "ratings": {i: {"label": "值得看"} for i in ids}}
        two["ratings"][ids[0]] = {"label": "不该推", "reasons": ["照片重复"], "note": ""}
        report = review.score(stories, [one, two])
        self.assertEqual(report["labelled"], 10)
        self.assertEqual(report["labels"], {"值得看": 9, "不该推": 1})
        self.assertEqual(len(report["should_not_show"]), 1)
        self.assertEqual(report["should_not_show"][0]["reviews"][0]["reasons"], ["照片重复"])
        self.assertAlmostEqual(report["worth_lower"], review.wilson_lower(9, 10))
        self.assertFalse(report["passes"])  # 9/10 has a lower bound near 0.65
        self.assertEqual(report["unrated"], [])
        self.assertEqual(report["problems_ticked"], {"照片重复": 1})

    def test_notes_on_any_label_are_kept_and_unrated_stories_listed(self):
        stories = [{"user": "a", "day": "2015-01-01", "key": "k1", "kind": "event"},
                   {"user": "a", "day": "2015-01-02", "key": "k2", "kind": "event"}]
        ids = [review.story_id(s) for s in stories]
        one = {"reviewer": "x", "ratings": {ids[0]: {"label": "值得看", "reasons": ["照片重复"], "note": "第二三张重复"}}}
        report = review.score(stories, [one])
        self.assertEqual(report["unrated"], [ids[1]])
        self.assertEqual(report["comments"][0]["label"], "值得看")
        self.assertEqual(report["comments"][0]["note"], "第二三张重复")

    def test_a_partial_export_does_not_pass_the_gate(self):
        stories = [{"user": "a", "day": f"2015-01-{d:02d}", "key": f"k{d}", "kind": "event"} for d in range(1, 31)]
        ids = [review.story_id(s) for s in stories]
        partial = {"reviewer": "x", "ratings": {i: {"label": "值得看"} for i in ids[:20]}}  # 20/20 has a lower bound above 0.8
        report = review.score(stories, [partial])
        self.assertGreaterEqual(report["worth_lower"], 0.8)
        self.assertEqual(len(report["unrated"]), 10)
        self.assertFalse(report["passes"])
        whole = {"reviewer": "x", "ratings": {i: {"label": "值得看"} for i in ids}}
        self.assertTrue(review.score(stories, [whole])["passes"])

    def test_wilson_lower_matches_the_stage5_numbers(self):
        self.assertAlmostEqual(review.wilson_lower(87, 90), 0.919, places=3)
        self.assertAlmostEqual(review.wilson_lower(75, 90), 0.759, places=3)


class TemplateTest(unittest.TestCase):
    def test_fallback_titles_follow_g1(self):
        otd = {"kind": "on_this_day", "day": "2015-02-05", "key": "on_this_day:02-05:2013", "picks": []}
        self.assertEqual(review.fallback_title(otd), ("2 年前的今天", "2013 年 2 月 5 日"))
        event = {"kind": "event", "day": "2015-02-05", "key": "event:2013-08-21T10:19", "picks": ["a", "b"]}
        self.assertEqual(review.fallback_title(event), ("2013 年 8 月 21 日", "2 张"))


class OwnerTest(unittest.TestCase):
    def setUp(self):
        self.stories = [{"user": "a", "day": f"2015-01-{d:02d}", "key": f"k{d}", "kind": "event" if d % 2 else "on_this_day"}
                        for d in range(1, 11)]
        self.ids = [review.story_id(s) for s in self.stories]

    def test_gate_counts_right_stories_and_a_tie_is_an_error(self):
        one = {"form": "owner", "library": "a", "reviewer": "x", "ratings": {i: {"ok": True, "like": 4} for i in self.ids}}
        two = {"form": "owner", "library": "a", "reviewer": "y", "ratings": {i: {"ok": True, "like": 2} for i in self.ids}}
        two["ratings"][self.ids[0]] = {"ok": False, "like": 1, "reasons": ["照片重复"], "note": "第二三张一样"}
        report = review.score_owner(self.stories, [one, two])
        self.assertEqual((report["rated"], report["right"]), (10, 9))
        self.assertEqual(report["errors"][0]["story"], self.ids[0])
        self.assertEqual(report["error_reasons"], {"照片重复": 1})
        self.assertAlmostEqual(report["right_lower"], review.wilson_lower(9, 10))
        self.assertFalse(report["passes"])
        self.assertEqual(report["liking"], {1: 1, 2: 9})  # median_low of (4, 2) is 2
        self.assertEqual(report["notes"][0]["note"], "第二三张一样")
        self.assertTrue(report["complete"])

    def test_only_the_owner_counts_and_an_unrated_story_voids_the_round(self):
        mine = {"form": "owner", "library": "a", "reviewer": "x", "ratings": {i: {"ok": True, "like": 5} for i in self.ids[:9]}}
        stranger = {"form": "owner", "library": "b", "reviewer": "y", "ratings": {self.ids[9]: {"ok": True, "like": 5}}}
        nameless = {"form": "owner", "reviewer": "z", "ratings": {self.ids[9]: {"ok": True, "like": 5}}}
        report = review.score_owner(self.stories, [mine, stranger, nameless])
        self.assertEqual(report["ignored_not_owner"], 2)
        self.assertEqual(report["rated"], 9)
        self.assertEqual(report["unrated"], [self.ids[9]])
        self.assertFalse(report["complete"])
        self.assertFalse(report["passes"])  # incomplete, whatever the share

    def test_an_unfinished_rating_leaves_its_story_unrated(self):
        ratings = {i: {"ok": True, "like": 4} for i in self.ids}
        ratings[self.ids[0]] = {"ok": False, "like": 2, "reasons": []}  # an error with no kind
        ratings[self.ids[1]] = {"ok": True}  # no liking
        report = review.score_owner(self.stories, [{"form": "owner", "library": "a", "reviewer": "x", "ratings": ratings}])
        self.assertEqual(report["unfinished"], 2)
        self.assertEqual(report["unrated"], sorted(self.ids[:2]))
        self.assertFalse(report["complete"])
        self.assertFalse(report["passes"])

    def test_the_strict_reading_counts_ticked_and_noted_errors(self):
        ratings = {i: {"ok": True, "like": 4} for i in self.ids}
        ratings[self.ids[0]] = {"ok": True, "like": 4, "reasons": ["照片重复"]}  # 对 with a concrete kind
        ratings[self.ids[1]] = {"ok": True, "like": 5, "reasons": ["其他"]}  # 其他 alone is not an error
        ratings[self.ids[2]] = {"ok": True, "like": 4, "note": "截图混进来了"}  # read by hand
        ratings[self.ids[3]] = {"ok": False, "like": 5, "reasons": ["标题或文字不对"]}  # read as a misunderstanding
        report = review.score_owner(self.stories, [{"form": "owner", "library": "a", "reviewer": "x",
                                                    "ratings": ratings}],
                                    note_errors={self.ids[2]: "照片不该放在一起"}, not_errors={self.ids[3]})
        self.assertEqual((report["rated"], report["right"], report["clicked_right"]), (10, 8, 9))
        self.assertEqual(sorted(e["story"] for e in report["errors"]), sorted(self.ids[:1] + self.ids[2:3]))
        self.assertEqual(report["error_reasons"], {"照片重复": 1, "照片不该放在一起": 1})

    def test_the_error_boxes_stay_hidden_after_right(self):
        self.assertIn(".why[hidden]{display:none}", review.STYLE)  # .why{display:flex} beat [hidden] (round 1)

    def test_three_reviewers_take_the_middle_liking_and_the_majority_ok(self):
        answers = [{"form": "owner", "library": "a", "reviewer": r,
                    "ratings": {self.ids[0]: {"ok": ok, "like": like, "reasons": [] if ok else ["照片重复"]}}}
                   for r, ok, like in (("x", True, 5), ("y", False, 3), ("z", True, 1))]
        report = review.score_owner(self.stories[:1], answers)
        self.assertEqual(report["right"], 1)
        self.assertEqual(report["liking"], {3: 1})

    def test_the_owner_page_asks_both_questions(self):
        html_worth = review.rating_html("worth")
        html_owner = review.rating_html("owner")
        self.assertIn("值得看", html_worth)
        self.assertIn('data-q="ok"', html_owner)
        self.assertIn('data-q="like"', html_owner)
        self.assertNotIn("值得看", html_owner)
        self.assertIn("(r.reasons || []).length > 0", review.PAGE_OWNER)  # an error needs its kind

    def test_an_owner_page_holds_one_library(self):
        stories = [{"user": u, "day": "2015-01-01", "key": "k", "kind": "event", "picks": [], "cover": ""} for u in "ab"]
        with self.assertRaises(ValueError):
            review.build_page(stories, {}, form="owner")


if __name__ == "__main__":
    unittest.main()
