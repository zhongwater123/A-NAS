"""Stage 6's review: which days are picked, how a story's label is decided, and the gate."""

import io
import json
import os
import tempfile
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



def story(n, picks):
    return {"user": "P1", "day": f"2015-01-{n:02d}", "kind": "event", "key": f"event:2014-03-{n:02d}T10:00",
            "picks": picks, "cover": picks[0]}


def generated(stories, title):
    """memories_generate's output for these stories, every one with a model title."""
    return {"stories": [{"user": s["user"], "key": s["key"], "day": s["day"], "kind": s["kind"],
                         "key_photos": review.key_order(s), "template_title": "t", "template_subtitle": "",
                         "captioned": {"source": "model", "title": title, "subtitle": "副", "segments": []}}
                        for s in stories]}


class ContentVersionTest(unittest.TestCase):
    """Titles and answers are bound to the photos and words the owner actually saw (made-up stories)."""

    def setUp(self):
        self.before = [story(n, [f"teamlib:P1/{n}a.jpg", f"teamlib:P1/{n}b.jpg", f"teamlib:P1/{n}c.jpg"])
                       for n in range(1, 21)]
        # the same library, day and story key, every photo swapped
        self.after = [story(n, [f"teamlib:P1/{n}x.jpg", f"teamlib:P1/{n}y.jpg", f"teamlib:P1/{n}z.jpg"])
                      for n in range(1, 21)]
        self.dir = tempfile.mkdtemp()

    def titles(self, stories, title="旧标题"):
        path = os.path.join(self.dir, "titles.json")
        with open(path, "w", encoding="utf-8") as file:
            json.dump(generated(stories, title), file, ensure_ascii=False)
        return review.titles_by_story(path)

    def answers(self, stories, titles):
        versions = review.shown_versions(stories, titles)
        return [{"form": "owner", "library": "P1", "reviewer": "x", "round": "",
                 "ratings": {sid: {"ok": True, "like": 5, "version": v} for sid, v in versions.items()}}]

    def test_a_title_written_for_other_photos_or_another_day_falls_back_to_the_template(self):
        old = self.titles(self.before)
        self.assertEqual(review.shown_title(self.before[0], old)[0], "旧标题")
        self.assertEqual(review.shown_title(self.after[0], old)[3], "stale")
        self.assertEqual(review.shown_title(self.after[0], old)[:2], review.fallback_title(self.after[0]))
        moved = {**self.before[0], "day": "2015-02-01"}
        self.assertEqual(review.shown_title(moved, old)[3], "stale")
        self.assertEqual(review.shown_title(self.after[0], {})[3], "template")

    def test_the_page_shows_the_fallback_and_marks_each_story_with_its_version(self):
        folder = os.path.join(self.dir, "teamlib", "P1")
        os.makedirs(folder)
        for s in self.after[:1]:
            for key in s["picks"]:
                out = io.BytesIO()
                review.Image.new("RGB", (8, 8), (90, 120, 150)).save(out, "JPEG")
                with open(os.path.join(folder, key.split("/", 1)[1]), "wb") as file:
                    file.write(out.getvalue())
        text = review.build_page(self.after[:1], self.titles(self.before), base=self.dir, form="owner")
        self.assertNotIn("旧标题", text)
        self.assertIn(review.fallback_title(self.after[0])[0], text)
        version = review.shown_versions(self.after[:1], self.titles(self.before))[review.story_id(self.after[0])]
        self.assertIn(f'data-version="{version}"', text)
        self.assertIn("r.version === card.dataset.version", text)

    def test_answers_for_the_photos_shown_before_do_not_pass_the_new_version(self):
        old_titles = self.titles(self.before)
        stale = self.answers(self.before, old_titles)  # 20 good ratings of what the owner saw last round
        versions = review.shown_versions(self.after, self.titles(self.after, "新标题"))
        report = review.score_owner(self.after, stale, versions=versions)
        self.assertEqual((report["rated"], report["stale"], report["complete"], report["passes"]), (0, 20, False, False))
        self.assertEqual((report["estimate"]["rated"], report["estimate"]["right"]), (20, 20))  # listed as an estimate
        # the same photos with a new title are another version too
        report = review.score_owner(self.before, stale, versions=review.shown_versions(self.before, self.titles(
            self.before, "新标题")))
        self.assertEqual((report["rated"], report["passes"]), (0, False))
        # an export from before versions existed is stale as well
        unversioned = [{**stale[0], "ratings": {sid: {"ok": True, "like": 5} for sid in stale[0]["ratings"]}}]
        self.assertEqual(review.score_owner(self.before, unversioned, versions=review.shown_versions(
            self.before, old_titles))["rated"], 0)
        # ratings of what is shown now count
        fresh = self.answers(self.after, self.titles(self.after, "新标题"))
        report = review.score_owner(self.after, fresh, versions=versions)
        self.assertEqual((report["rated"], report["stale"], report["passes"]), (20, 0, True))


class NasExportTest(unittest.TestCase):
    """A tools/memoryreview export becomes an owner page whose answers bind to what the app showed (made up)."""

    def setUp(self):
        self.dir = tempfile.mkdtemp()
        photos = os.path.join(self.dir, "photos")
        os.makedirs(photos)
        for n in range(4):
            out = io.BytesIO()
            review.Image.new("RGB", (8, 8), (40 * n, 120, 150)).save(out, "JPEG")
            with open(os.path.join(photos, f"{n:064x}.jpg"), "wb") as file:
                file.write(out.getvalue())

        def photo(n):
            return {"id": f"a{n}", "object": f"{n:064x}", "mediaType": "image/jpeg", "file": f"photos/{n:064x}.jpg"}

        self.export = {"since": "2027-01-01", "libraries": [{"id": "lib1", "kind": "private", "reviewer": "u1",
                                                             "memories": 2}],
                       "memories": [
                           {"libraryId": "lib1", "key": "theme:sea:2026", "kind": "theme", "day": "2027-01-05",
                            "title": "海边的一天", "why": "你拍过不少这类照片", "titleSource": "model", "coverId": "a1",
                            "photos": [photo(0), photo(1), photo(2)]},
                           {"libraryId": "lib1", "key": "person_recent:p1:2027-Q1", "kind": "person",
                            "day": "2027-01-09", "title": "家人最近", "why": "家人最近的照片", "titleSource": "template",
                            "coverId": "a3", "photos": [photo(3), photo(0)]}]}

    def titles(self, written):
        path = os.path.join(self.dir, "titles.json")
        with open(path, "w", encoding="utf-8") as file:
            json.dump(written, file, ensure_ascii=False)
        return review.titles_by_story(path)

    def test_the_page_shows_the_apps_words_and_photos(self):
        stories, written = review.from_export(self.export)
        titles = self.titles(written)
        theme, person = stories
        self.assertEqual(theme["cover"], f"nas:lib1/{1:064x}.jpg")
        self.assertEqual(person["picks"], [f"nas:lib1/{3:064x}.jpg", f"nas:lib1/{0:064x}.jpg"])
        self.assertEqual(review.shown_title(theme, titles), ("海边的一天", "你拍过不少这类照片", [], "model"))
        self.assertEqual(review.shown_title(person, titles), ("家人最近", "家人最近的照片", [], "template"))
        text = review.build_page(stories, titles, form="owner", nas=os.path.join(self.dir, "photos"))
        for words in ("海边的一天", "家人最近的照片", "人物与宠物", review.NAS_DAYS):
            self.assertIn(words, text)
        self.assertNotIn(review.SIMULATED_DAYS, text)
        versions = review.shown_versions(stories, titles)
        for version in versions.values():
            self.assertIn(f'data-version="{version}"', text)
        answers = [{"form": "owner", "library": "lib1", "reviewer": "u1", "round": "",
                    "ratings": {sid: {"ok": True, "like": 4, "version": v} for sid, v in versions.items()}}]
        report = review.score_owner(stories, answers, versions=versions)
        self.assertEqual((report["rated"], report["stale"]), (2, 0))

    def test_a_nas_photo_needs_the_exports_photos(self):
        stories, written = review.from_export(self.export)
        with self.assertRaises(ValueError):
            review.build_page(stories[:1], self.titles(written), form="owner")

    def test_people_and_themes_have_a_fallback_title(self):
        stories, _ = review.from_export(self.export)
        self.assertEqual(review.fallback_title(stories[0]), ("主题", "3 张"))
        self.assertEqual(review.fallback_title(stories[1]), ("人物与宠物", "2 张"))


if __name__ == "__main__":
    unittest.main()
