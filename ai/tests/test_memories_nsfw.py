import csv
import io
import json
import os
import tempfile
import unittest
from unittest import mock

try:
    import numpy  # noqa: F401
    import PIL.Image
except ImportError:  # make ai-test runs on the standard library; the evaluation needs these
    raise unittest.SkipTest("the evaluation needs NumPy and Pillow") from None

from eval import memories_nsfw as nsfw


class ReportTest(unittest.TestCase):
    def test_report_counts_the_library_and_the_judged(self):
        items = [{"signal": "nudity", "key": "a", "answer": "yes"}, {"signal": "nudity", "key": "b", "answer": "no"},
                 {"signal": "nudity", "key": "c", "answer": "unsure"}, {"signal": "blur", "key": "d", "answer": "yes"}]
        with tempfile.TemporaryDirectory() as folder:
            path = os.path.join(folder, "s1.json")
            with open(path, "w", encoding="utf-8") as file:
                json.dump({"items": items}, file)
            self.assertEqual(nsfw.judged_nudity(path), {"a": 1, "b": 0})
            table = {"a": {"nudity": 0.70}, "b": {"nudity": 0.68}, "c": {"nudity": 0.50}, "d": {"nudity": None}}
            scores = {"a": 0.96, "b": 0.40, "c": 0.92, "d": 0.01}
            with mock.patch.object(nsfw, "read_scores", return_value=scores):
                out = nsfw.report(["marqo"], path, table)
        self.assertEqual(out["vector_tail"], 2)
        model = out["models"]["marqo"]
        self.assertEqual(model["auc_on_judged"], 1.0)
        at_09 = next(line for line in model["thresholds"] if line["threshold"] == 0.9)
        # a (judged yes, inside the vector tail) and c (unjudged, outside it).
        self.assertEqual((at_09["library_flagged"], at_09["inside_vector_tail"], at_09["outside_vector_tail"]), (2, 1, 1))
        self.assertEqual((at_09["judged"], at_09["judged_yes"], at_09["judged_recall"]), (1, 1, 1.0))


class RuleTest(unittest.TestCase):
    def test_any_signal_blocks_and_every_reason_is_kept(self):
        signals = {"vector": {"a": 0.70, "b": 0.60, "c": None}, "marqo": {"a": 0.9, "b": 0.49, "c": 0.5},
                   "falconsai": {"a": 0.1, "b": 0.6, "c": 0.0}}
        self.assertEqual(nsfw.s7_blocked(signals), {"a": ["vector", "marqo"], "b": ["falconsai"], "c": ["marqo"]})


class BlockTest(unittest.TestCase):
    """The list is only written when all three signals scored every photo of the round."""

    def setUp(self):
        self.table = {"a": {"nudity": 0.1}, "b": {"nudity": 0.7}, "c": {"nudity": None}}

    def write(self, scores, block_unscored=False):
        with tempfile.TemporaryDirectory() as folder, \
                mock.patch.object(nsfw, "read_scores", side_effect=lambda model, _dataset: scores.get(model, {})):
            path = os.path.join(folder, "s7-blocked.csv")
            try:
                result = nsfw.write_blocked(self.table, path, "teamlib", block_unscored)
            except nsfw.IncompleteScores:
                self.assertFalse(os.path.exists(path))
                raise
            with open(path, encoding="utf-8", newline="") as file:
                return result, {row["key"]: row["reasons"] for row in csv.DictReader(file)}

    def test_missing_model_files_are_refused_with_counts(self):
        # Before: a list holding the vector's hits alone, written as if complete.
        with self.assertRaises(nsfw.IncompleteScores) as caught:
            self.write({})
        self.assertEqual({n: len(k) for n, k in caught.exception.missing.items()},
                         {"vector": 1, "marqo": 3, "falconsai": 3})
        self.assertIn("marqo 缺 3", str(caught.exception))

    def test_scores_of_photos_no_longer_in_the_table_are_left_out(self):
        full = {"a": 0.1, "b": 0.1, "c": 0.1, "removed": 0.99}
        self.table["c"]["nudity"] = 0.1
        result, rows = self.write({"marqo": full, "falconsai": full})
        self.assertEqual((result[0], set(rows)), (1, {"b"}))

    def test_a_partial_run_is_refused(self):
        partial = {"marqo": {"a": 0.9, "b": 0.1}, "falconsai": {"a": 0.1, "b": 0.1, "c": 0.1}}
        with self.assertRaises(nsfw.IncompleteScores) as caught:
            self.write(partial)
        self.assertEqual(caught.exception.missing["marqo"], ["c"])

    def test_complete_scores_write_the_list(self):
        self.table = {k: {"nudity": 0.1} for k in "abc"} | {"b": {"nudity": 0.7}}
        full = {"marqo": {"a": 0.9, "b": 0.1, "c": 0.1}, "falconsai": {"a": 0.1, "b": 0.1, "c": 0.1}}
        (count, total, missing), rows = self.write(full)
        self.assertEqual((count, total, missing), (2, 3, {"vector": 0, "marqo": 0, "falconsai": 0}))
        self.assertEqual(rows, {"a": "Marqo ≥ 0.5", "b": "向量文字查询 ≥ 0.6723"})

    def test_block_unscored_keeps_out_what_a_signal_did_not_score(self):
        partial = {"marqo": {"a": 0.9, "b": 0.1}, "falconsai": {"a": 0.1, "b": 0.1, "c": 0.1}}
        (count, _total, missing), rows = self.write(partial, block_unscored=True)
        self.assertEqual((count, missing), (3, {"vector": 1, "marqo": 1, "falconsai": 0}))
        self.assertEqual(rows["c"], "没有向量分数；没有 Marqo 分数")


    def test_a_score_that_is_not_a_number_counts_as_missing(self):
        self.table = {k: {"nudity": 0.1} for k in "ab"} | {"c": {"nudity": float("nan")}}
        scores = {"marqo": {"a": float("nan"), "b": 0.1, "c": 0.1}, "falconsai": {"a": 0.1, "b": 0.1, "c": 0.1}}
        with self.assertRaises(nsfw.IncompleteScores) as caught:
            self.write(scores)
        self.assertEqual(caught.exception.missing, {"vector": ["c"], "marqo": ["a"], "falconsai": []})
        (count, _total, _missing), rows = self.write(scores, block_unscored=True)
        self.assertEqual((count, sorted(rows)), (2, ["a", "c"]))


class DecodeTest(unittest.TestCase):
    def test_one_unreadable_picture_is_left_out_and_the_rest_go_on(self):
        out = io.BytesIO()
        PIL.Image.new("RGB", (8, 6)).save(out, format="PNG")
        good, failed = out.getvalue(), []
        items = [("a", good), ("bad", b"not a picture"), ("cut", good[:40]), ("b", good)]
        self.assertEqual(list(nsfw.decoded(items, lambda picture: picture.size, failed)), [("a", (8, 6)), ("b", (8, 6))])
        self.assertEqual([line.split(":")[0] for line in failed], ["bad", "cut"])
        for limit, keys in ((1, ["a"]), (2, ["a", "b"]), (None, ["a", "b"])):  # two that cannot be read lie between them
            with self.subTest(limit=limit):
                self.assertEqual([key for key, _size in nsfw.decoded(items, lambda picture: picture.size, [], limit)], keys)


class DrawTest(unittest.TestCase):
    def test_a_hashed_prefix_reuses_answers_and_withholds_possible_children(self):
        union = [f"k{i}" for i in range(20)]
        order = nsfw.sample_order(union)
        labels = {order[0]: 1}
        shares = dict.fromkeys(union, 0.0) | {order[1]: 0.5}
        del shares[order[2]]  # unreadable: treated as a possible child
        picked = nsfw.draw(union, labels, shares, size=3)
        self.assertEqual(picked["sampled"], order[:6])
        self.assertEqual(picked["reused"], [order[0]])
        self.assertEqual(picked["withheld"], [order[1], order[2]])
        self.assertEqual(picked["shown"], order[3:6])


if __name__ == "__main__":
    unittest.main()
