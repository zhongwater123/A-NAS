"""Stage 6's review: which days are picked, what the owner is shown, how a story's label is decided, and the gate."""

import json
import os
import tempfile
import unittest
from unittest import mock

try:
    import numpy  # noqa: F401
    from PIL import Image
except ImportError:  # make ai-test runs on the standard library; the evaluation needs these
    raise unittest.SkipTest("the evaluation needs NumPy and Pillow") from None

from eval import memories_review as review


def story(day, photos="abc", kind="event", user="P1"):
    picks = [f"teamlib:P1/{day}{name}.jpg" for name in photos]
    return {"user": user, "day": f"2015-01-{day:02d}", "kind": kind, "key": f"event:2014-03-{day:02d}T10:00",
            "picks": picks, "cover": picks[0]}


def answer(ratings, library="P1"):
    return {"form": "owner", "library": library, "reviewer": "x", "ratings": ratings}


class SelectTest(unittest.TestCase):
    def test_picks_users_and_days_by_hash_and_keeps_every_story_of_a_day(self):
        shown = [story(day, kind=kind, user=user) for user in "abcd" for day in range(1, 21)
                 for kind in ("event", "on_this_day")]
        picked = review.select_days(shown, users=3, days=10)
        self.assertEqual(len({s["user"] for s in picked}), 3)
        self.assertEqual((len({(s["user"], s["day"]) for s in picked}), len(picked)), (30, 60))
        self.assertEqual(review.select_days(shown[::-1], users=3, days=10)[::2], picked[1::2])  # the same days again

    def test_fallback_titles_follow_g1(self):
        for kind, key, expected in (("on_this_day", "on_this_day:02-05:2013", ("2 年前的今天", "2013 年 2 月 5 日")),
                                    ("event", "event:2013-08-21T10:19", ("2013 年 8 月 21 日", "3 张")),
                                    # No day, and no person's id.
                                    ("person", "person_together:c7+c9:2014", ("人物", "3 张")),
                                    ("theme", "theme:snow:2014", ("主题", "3 张"))):
            self.assertEqual(review.fallback_title({"kind": kind, "day": "2015-02-05", "key": key,
                                                    "picks": ["a", "b", "c"]}), expected)


class OwnerTest(unittest.TestCase):
    def test_the_gate(self):
        stories = [story(day, kind="event" if day % 2 else "on_this_day") for day in range(1, 11)]
        ids = [review.story_id(s) for s in stories]

        def ratings(**changes):
            """A good rating of every story, but for those named s0, s1...; None leaves the story out."""
            items = {sid: changes.get(f"s{i}", {"ok": True, "like": 4}) for i, sid in enumerate(ids)}
            return {sid: item for sid, item in items.items() if item}

        def error(like, *reasons, **note):
            return {"ok": False, "like": like, "reasons": list(reasons), **note}

        nine = answer(ratings(s9=None))
        last = {ids[9]: {"ok": True, "like": 5}}
        disagreeing = [answer({ids[i]: item for i, item in enumerate(items)}) for items in (
            [{"ok": True, "like": 5}, error(4, "照片重复")], [error(3, "照片重复"), error(3, "照片重复")],
            [{"ok": True, "like": 1}, {"ok": True, "like": 4}])]
        for name, answers, options, expected in (
                ("ten of ten are too few to pass", [answer(ratings())], {},
                 {"rated": 10, "right": 10, "complete": True, "passes": False,
                  "right_lower": review.wilson_lower(10, 10)}),
                ("a tie is an error, the liking the lower middle",
                 [answer(ratings()), answer(ratings(s0=error(1, "照片重复", note="第二三张一样")))], {},
                 {"right": 9, "error_reasons": {"照片重复": 1}, "liking": {1: 1, 4: 9}, "complete": True,
                  "by_kind": {"event": {"right": 4, "error": 1, "liking_mean": 3.4},
                              "on_this_day": {"right": 5, "error": 0, "liking_mean": 4.0}}}),
                ("the majority and the middle of three", disagreeing, {},
                 {"rated": 2, "right": 1, "liking": {3: 1, 4: 1}}),
                ("only the owner counts, and an unrated story voids the round",
                 [nine, answer(last, "b"), answer(last, None)], {},
                 {"ignored_not_owner": 2, "rated": 9, "unrated": [ids[9]], "complete": False, "passes": False}),
                ("an error without a kind and a missing liking are unfinished",
                 [answer(ratings(s0=error(2), s1={"ok": True}))], {},
                 {"unfinished": 2, "unrated": ids[:2], "complete": False}),
                ("the strict reading: ticked, 其他 alone, read from a note, read as a misunderstanding",
                 [answer(ratings(s0={"ok": True, "like": 4, "reasons": ["照片重复"]},
                                 s1={"ok": True, "like": 5, "reasons": ["其他"]},
                                 s3=error(5, "标题或文字不对")))],
                 {"note_errors": {ids[2]: "照片不该放在一起"}, "not_errors": {ids[3]}},
                 {"right": 8, "clicked_right": 9, "error_reasons": {"照片重复": 1, "照片不该放在一起": 1}})):
            with self.subTest(name):
                report = review.score_owner(stories, answers, **options)
                self.assertEqual({key: report[key] for key in expected}, expected)
        report = review.score_owner(stories, [answer(ratings(s0=error(1, "照片重复", note="第二三张一样")))])
        self.assertEqual([(e["story"], e["kind"]) for e in report["errors"]], [(ids[0], "event")])
        self.assertEqual([(n["story"], n["note"]) for n in report["notes"]], [(ids[0], "第二三张一样")])


class ContentVersionTest(unittest.TestCase):
    """Titles and answers are bound to the photos and words the owner actually saw (made-up stories)."""

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.dir = folder.name
        self.before = [story(day) for day in range(1, 21)]
        self.after = [story(day, photos="xyz") for day in range(1, 21)]  # the same days and keys, every photo swapped

    def titles(self, stories, title="旧标题"):
        """titles_by_story of memories_generate's output for these stories, every one with a model title."""
        path = os.path.join(self.dir, "titles.json")
        with open(path, "w", encoding="utf-8") as file:
            written = {"source": "model", "title": title, "subtitle": "副", "segments": [{"line": "一句"}]}
            json.dump({"stories": [{**s, "key_photos": review.key_order(s), "template_title": "t",
                                    "template_subtitle": "", "captioned": written} for s in stories]}, file)
        return review.titles_by_story(path)

    def test_a_title_written_for_other_photos_or_another_day_falls_back_to_the_template(self):
        titles, first = self.titles(self.before), self.before[0]
        more = {**first, "picks": [*first["picks"], "teamlib:P1/1d.jpg"]}  # the key photos are the same
        self.assertEqual(review.shown_title(first, titles), ("旧标题", "副", ["一句"], "model"))
        for changed in (self.after[0], {**first, "day": "2015-02-01"}, more):
            self.assertEqual(review.shown_title(changed, titles), (*review.fallback_title(changed), [], "stale"))
        self.assertEqual(review.shown_title(first, {})[3], "template")
        for written in titles.values():
            written["picks"] = None  # a file from before the photos were stored
        self.assertEqual(review.shown_title(more, titles)[3], "model")

    def test_the_page_shows_one_library_with_each_story_s_version_and_words(self):
        os.makedirs(os.path.join(self.dir, "teamlib", "P1"))
        shown = self.after[0]
        for key in shown["picks"]:
            Image.new("RGB", (8, 8)).save(os.path.join(self.dir, "teamlib", *key.removeprefix("teamlib:").split("/")))
        titles = self.titles(self.before)
        text = review.build_page([shown], titles, base=self.dir)
        self.assertNotIn("旧标题", text)
        self.assertIn(review.fallback_title(shown)[0], text)
        self.assertIn(f'data-version="{review.shown_versions([shown], titles)[review.story_id(shown)]}"', text)
        # .why{display:flex} beat the hidden attribute in round 1, and owners who chose 对 ticked errors.
        self.assertIn(".why[hidden]{display:none}", text)
        # An answer kept for another version is not shown again.
        self.assertIn("r.version === card.dataset.version", text)
        # A title that looks like one of the page's own places to fill is shown as it is.
        with mock.patch.object(review, "shown_title", return_value=("{{ROUND}}与{{EXTRA}}", "", [], "model")):
            text = review.build_page([shown], {}, base=self.dir, round_tag="-round2")
        self.assertIn("<h3>{{ROUND}}与{{EXTRA}}</h3>", text)
        self.assertEqual(text.count("{{"), 2)
        with self.assertRaises(ValueError):
            review.build_page([shown, story(1, user="P2")], {}, base=self.dir)

    def test_answers_for_what_was_shown_before_do_not_pass_the_new_version(self):
        old = review.shown_versions(self.before, self.titles(self.before))
        new = review.shown_versions(self.after, self.titles(self.after, "新标题"))
        retitled = review.shown_versions(self.before, self.titles(self.before, "新标题"))
        first = next(iter(new))
        for name, given, shown, rated in (("ratings of what is shown", new, new, 20), ("other photos", old, new, 0),
                                          ("one story had other photos", new | {first: old[first]}, new, 19),
                                          ("the same photos under a new title", old, retitled, 0),
                                          ("an export from before versions existed", dict.fromkeys(new), new, 0)):
            with self.subTest(name):
                ratings = {sid: {"ok": True, "like": 5, "version": version} for sid, version in given.items()}
                report = review.score_owner(self.after, [answer(ratings)], versions=shown)
                self.assertEqual([report[k] for k in ("rated", "stale", "complete", "passes")],
                                 [rated, 20 - rated, rated == 20, rated == 20])
                # The estimate counts the stale ones too.
                self.assertEqual((report["estimate"]["rated"], report["estimate"]["right"]), (20, 20))


if __name__ == "__main__":
    unittest.main()
