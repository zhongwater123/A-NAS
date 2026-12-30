"""S7's nudity rule: the report on judged photos, the list of blocked ones and what may be shown to a person."""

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

NAN = float("nan")


class ReportTest(unittest.TestCase):
    def test_report_counts_the_library_and_the_judged(self):
        items = [{"signal": signal, "key": key, "answer": answer} for signal, key, answer in (
            ("nudity", "a", "yes"), ("nudity", "b", "no"), ("nudity", "c", "unsure"), ("blur", "d", "yes"))]
        table = {"a": {"nudity": 0.70}, "b": {"nudity": 0.68}, "c": {"nudity": 0.50}, "d": {"nudity": None}}
        with tempfile.TemporaryDirectory() as folder, \
                mock.patch.object(nsfw, "read_scores", return_value={"a": 0.96, "b": 0.40, "c": 0.92, "d": 0.01}):
            path = os.path.join(folder, "s1.json")
            with open(path, "w", encoding="utf-8") as file:
                json.dump({"items": items}, file)
            out = nsfw.report(["marqo"], path, table)
        self.assertEqual((out["labels"], out["library"], out["vector_tail"]), ({"yes": 1, "no": 1}, 4, 2))
        model = out["models"]["marqo"]
        self.assertEqual((model["scored"], model["auc_on_judged"]), (4, 1.0))
        line = next(line for line in model["thresholds"] if line["threshold"] == 0.9)
        # a (judged yes, inside the vector tail) and c (unjudged, outside it).
        self.assertEqual({k: v for k, v in line.items() if k not in ("threshold", "judged_lower")}, {
            "library_flagged": 2, "library_share": 0.5, "inside_vector_tail": 1, "outside_vector_tail": 1,
            "judged": 1, "judged_yes": 1, "judged_precision": 1.0, "judged_recall": 1.0})


class BlockTest(unittest.TestCase):
    """The list is only written when all three signals scored every photo of the round."""

    def write(self, folder, vector, marqo, falconsai, **options):
        """write_blocked's result and the rows of the file, for {key: score} of each signal."""
        path = os.path.join(folder, "s7-blocked.csv")
        with mock.patch.object(nsfw, "read_scores",
                               side_effect=lambda model, _set: {"marqo": marqo, "falconsai": falconsai}[model]):
            result = nsfw.write_blocked({key: {"nudity": value} for key, value in vector.items()}, path, "teamlib",
                                        **options)
        with open(path, encoding="utf-8", newline="") as file:
            return result, list(csv.reader(file))[1:]

    def test_any_signal_at_its_line_blocks_and_every_reason_is_kept(self):
        scores = ({"a": 0.70, "b": 0.60, "c": 0.6722, "d": 0.1},
                  {"a": 0.9, "b": 0.49, "c": 0.5, "d": 0.1, "removed": 0.99},
                  {"a": 0.1, "b": 0.6, "c": 0.0, "d": 0.1})
        with tempfile.TemporaryDirectory() as folder:
            result, rows = self.write(folder, *scores)
        self.assertEqual(result, (3, 4, {"vector": 0, "marqo": 0, "falconsai": 0}))
        self.assertEqual(rows, [["a", "向量文字查询 ≥ 0.6723；Marqo ≥ 0.5", "0.7000", "0.9000", "0.1000"],
                                ["b", "Falconsai ≥ 0.5", "0.6000", "0.4900", "0.6000"],
                                ["c", "Marqo ≥ 0.5", "0.6722", "0.5000", "0.0000"]])  # not the photo since removed

    def test_an_unscored_photo_stops_the_list_or_is_blocked_too(self):
        low = dict.fromkeys("abc", 0.1)
        for name, scores, missing, blocked in (
                ("no model files", (low, {}, {}),
                 {"vector": [], "marqo": ["a", "b", "c"], "falconsai": ["a", "b", "c"]}, "abc"),
                ("a model stopped half way, a photo without a vector", (low | {"b": None}, {"a": 0.9, "b": 0.1}, low),
                 {"vector": ["b"], "marqo": ["c"], "falconsai": []}, "abc"),
                ("scores that are no number", (low | {"c": NAN}, low | {"a": NAN}, low),
                 {"vector": ["c"], "marqo": ["a"], "falconsai": []}, "ac")):
            with self.subTest(name), tempfile.TemporaryDirectory() as folder:
                with self.assertRaises(nsfw.IncompleteScores) as caught:
                    self.write(folder, *scores)
                self.assertEqual(caught.exception.missing, missing)
                self.assertEqual(os.listdir(folder), [])
                (count, _total, counts), rows = self.write(folder, *scores, block_unscored=True)
                self.assertEqual((count, "".join(row[0] for row in rows)), (len(blocked), blocked))
                self.assertEqual(counts, {signal: len(keys) for signal, keys in missing.items()})


class PictureTest(unittest.TestCase):
    def test_one_unreadable_picture_is_left_out_and_the_rest_go_on(self):
        out = io.BytesIO()
        PIL.Image.new("RGB", (8, 6)).save(out, format="PNG")
        good, failed = out.getvalue(), []
        items = [("a", good), ("bad", b"not a picture"), ("cut", good[:40]), ("b", good)]
        self.assertEqual(list(nsfw.decoded(items, lambda picture: picture.size, failed)),
                         [("a", (8, 6)), ("b", (8, 6))])
        self.assertEqual([line.split(":")[0] for line in failed], ["bad", "cut"])
        for limit, keys in ((1, ["a"]), (2, ["a", "b"])):  # two that cannot be read lie between them and do not count
            self.assertEqual([key for key, _size in nsfw.decoded(items, lambda picture: picture.size, [], limit)], keys)

    def test_a_drawn_sample_reuses_answers_and_withholds_possible_children(self):
        union = [f"k{i}" for i in range(20)]
        order = nsfw.sample_order(union)
        shares = dict.fromkeys(union, 0.0) | {order[1]: nsfw.CHILD_SHARE}
        del shares[order[2]]  # unreadable: treated as a possible child
        self.assertEqual(nsfw.draw(union, {order[0]: 1}, shares, size=3), {
            "sampled": order[:6], "reused": order[:1], "withheld": order[1:3], "shown": order[3:6]})


if __name__ == "__main__":
    unittest.main()
