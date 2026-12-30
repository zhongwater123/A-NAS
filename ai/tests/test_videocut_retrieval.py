import importlib.util
import json
import unittest
from pathlib import Path
from unittest.mock import patch

from anas_videocut import retrieval as jd
from eval import videocut_fit_segments


class Retrieval(unittest.TestCase):
    def test_segment_training_excludes_unknowns(self):
        def case(q, key=""):
            return {"g": "g", "q": q, "key": key, "top": "a b c d e f", "evidence": json.dumps([[.5, .7, 2]] * 6)}

        gates = [{"method": "S", "rule": "fallback", "g": "g", "q": q, "truth": q, "bits": "10????"}
                 for q in ("有", "没有", "难负", "rank")]
        labels = [{"method": "JD", "key": "k", "q": "rank", "ids": "a b c d e f", "bits": "10????"}]
        rows = [case("有"), case("没有"), case("难负"), case("rank", "k")]
        with patch.object(videocut_fit_segments, "read", side_effect=[gates, labels, rows]):
            samples = list(videocut_fit_segments.samples(Path(".")))
        self.assertEqual([label for _, label in samples], [0] * 6 + [1, 0])

    def test_gate(self):
        self.assertFalse(jd.passes(.70, 1, 0))
        self.assertFalse(jd.passes(.98, .46, 0))
        self.assertTrue(jd.passes(.71, 1, 0))
        self.assertTrue(jd.passes(.98, jd.MEAN[1], 0))
        self.assertFalse(jd.passes(.5, .2, .1))
        self.assertTrue(jd.passes(.69, .8, 1))

    def test_fusion(self):
        self.assertEqual([r["index"] for r in jd.fuse([1, 0], [0, 1], [2])], [0, 1, 2])
        self.assertEqual(len(jd.fuse(range(30), range(30, 60), range(60, 90))), 60)
        self.assertEqual(jd.fuse([0], [0], [0])[0]["score"], 3 / 61)

    @unittest.skipUnless(importlib.util.find_spec("numpy"), "needs numpy")
    def test_prepared_documents_are_not_encoded_again(self):
        import numpy as np

        encoded = []

        def encode(texts):
            encoded.append(texts)
            return np.array([[1, 0] if "鲸鱼" in t else [0, 1] for t in texts])

        request = json.loads(Path(__file__).with_name("jd.json").read_text("utf8"))
        self.addCleanup(jd.index.cache_clear)
        self.addCleanup(jd._vectors.clear)
        with patch.object(jd, "providers", return_value=(encode, list)) as providers:
            self.assertEqual(jd.prepare({"documents": []}, {}), {})
            providers.assert_called_once_with()
            self.assertEqual(encoded, [])
            self.assertEqual(jd.prepare({"documents": request["documents"]}, {}), {})
            jd.prepare({"documents": request["documents"]}, {})
            self.assertEqual(len(encoded), 1)
            self.assertEqual(len(jd.retrieve(request, {})["matches"]), 3)
            self.assertEqual(encoded[1:], [["为这个句子生成表示以用于检索相关文章：鲸鱼"]])

    @unittest.skipUnless(importlib.util.find_spec("numpy"), "needs numpy")
    def test_retrieve(self):
        import numpy as np

        encoded = []

        def encode(texts):
            encoded.append(texts)
            return np.array([[1, 0] if "鲸鱼" in t else [0, 1] for t in texts])

        request = json.loads(Path(__file__).with_name("jd.json").read_text("utf8"))
        self.addCleanup(jd.index.cache_clear)
        self.addCleanup(jd._vectors.clear)
        with patch.object(jd, "providers", return_value=(encode, list)):
            result = jd.retrieve(request, {})
            self.assertEqual(encoded, [["草地。远景。小狗", "海面。近景。鲸鱼", "山地。鲸鱼。树"],
                                       ["为这个句子生成表示以用于检索相关文章：鲸鱼"]])
            self.assertEqual([m["index"] for m in result["matches"]], [1, 0, 2])
            self.assertEqual(result["matches"][2]["score"], 1 / 62)
            self.assertEqual(result["matches"][2]["text"], {"dense": 1., "bm25": 0})
            self.assertGreater(result["matches"][0]["text"]["bm25"], 0)
            request["documents"][0]["visual"] = .95
            request["query"] = "的了在有里上"
            request["peak"] = .69
            self.assertEqual(jd.retrieve(request, {}), {"matches": []})
            self.assertEqual(len(encoded), 3)
            request["documents"][1]["what"] = "船"
            jd.retrieve(request, {})
            self.assertEqual(len(encoded), 5)
            self.assertEqual(encoded[3], ["海面。近景。船"])

    @unittest.skipUnless(importlib.util.find_spec("numpy"), "needs numpy")
    def test_documents_no_one_has_described_go_by_their_pictures(self):
        import numpy as np

        def encode(texts):
            return np.array([[1, 0] if "鲸鱼" in t else [0, 1] for t in texts])

        request = json.loads(Path(__file__).with_name("jd-undescribed.json").read_text("utf8"))
        rows = request["documents"]
        described = [i for i, r in enumerate(rows) if not r.get("undescribed")]
        self.addCleanup(jd.index.cache_clear)
        self.addCleanup(jd._vectors.clear)
        with patch.object(jd, "providers", return_value=(encode, list)):
            matches = jd.retrieve(request, {})["matches"]
            # The one with neither words nor a picture score cannot be found.
            self.assertEqual([m["index"] for m in matches], [3, 1, 0, 4])
            self.assertEqual([m["text"] is None for m in matches], [False, False, True, True])
            # Those described pass and rank as if they were alone.
            alone = jd.retrieve({**request, "documents": [rows[i] for i in described]}, {})["matches"]
            self.assertEqual([{**m, "index": described[m["index"]]} for m in alone],
                             [m for m in matches if m["text"] is not None])
            # A picture not good enough finds nothing by itself, whatever the words do.
            matches = jd.retrieve({**request, "peak": .7}, {})["matches"]
            self.assertTrue(matches and all(m["text"] for m in matches))

    def test_nothing_described_needs_no_text_model(self):
        rows = [{"scene": "", "summary": "", "what": "", "visual": .8, "undescribed": True}]
        with patch.object(jd, "providers", side_effect=AssertionError("loaded")):
            self.assertEqual(jd.retrieve({"query": "鲸鱼", "peak": .8, "documents": rows}, {}),
                             {"matches": [{"index": 0, "score": 1 / 61, "text": None}]})
            self.assertEqual(jd.retrieve({"query": "鲸鱼", "peak": .7, "documents": rows}, {}), {"matches": []})

    def test_queries_pass_by_their_pictures_as_a_search_does(self):
        rows = [{"scene": "", "summary": "", "what": "", "visual": .8, "undescribed": True}]
        sample = json.loads(Path(__file__).with_name("picture-gate.json").read_text("utf8"))
        self.assertEqual(jd.picture_gate({"peaks": sample["peaks"]}, {}), {"passes": sample["passes"]})
        for peak, passes in zip(sample["peaks"], sample["passes"], strict=True):
            self.assertEqual(bool(jd.by_picture(peak, rows)), passes)
