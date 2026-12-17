"""Check exact-duration source footage through the compute Worker's fill entry."""

import importlib.util
import tempfile
import unittest

RUNTIME = importlib.util.find_spec("numpy") is not None
if RUNTIME:
    import numpy as np

    from anas_montage import worker
    from anas_montage.domain import fill


def request_for(first_start, first_end, *, pinned, joined=False):
    def card(cid, start, end, key):
        return {
            "id": cid, "video": "video", "start": start, "end": end,
            "times": [key], "frames": [f"{cid} image"],
            "answer": {"beats": [{"shot_size": "远景", "what": cid}]},
        }

    last_start = first_start + 10
    cards = {
        "first": card("first", first_start - (1 if joined else 0), first_end + (1 if joined else 0),
                      first_start + 1.1),
        "last": card("last", last_start, last_start + 4, last_start + 2),
    }
    slots = [[0.0, 2.0], [2.0, 4.0]]
    pictures = [{"beats": [f"{cid}/1"], "shows": cid, "link": ""} for cid in cards]
    request = {
        "op": "fill", "fps": 30, "cards": cards, "catalog": list(cards), "known": {},
        "rows": [{"video": "video", "start": c["start"], "end": c["end"]} for c in cards.values()],
        "music": {"parts": [{"level": "主歌"}]},
        "planned": {"answer": {"parts": [{"name": "片段", "pictures": pictures}]},
                    "slots": [[[slot] for slot in slots]]},
        "picked": {"parts": [{"scenes": [{"cards": [cid], "query": cid} for cid in cards]}]},
    }
    if pinned:
        request["pins"] = [{"part": 1, "picture": i, "slot": slot, "beat": f"{cid}/1"}
                           for i, (cid, slot) in enumerate(zip(cards, slots, strict=True), 1)]
    if joined:
        request["parts"] = {"video": [{"at": 0, "file": "earlier"}, {"at": first_start, "file": "chosen"},
                                      {"at": first_end, "file": "following"}]}
    return request


@unittest.skipUnless(RUNTIME, "requires local NumPy")
class FillFramesTest(unittest.TestCase):
    def filled(self, request):
        vectors = np.ones((len(request["rows"]), 8), dtype=np.float32)
        frame = np.tile([0, 255], (32, 16)).astype(np.uint8)
        around = np.stack([frame] * 3)
        request["arrays"] = [{"name": "vectors", "dtype": "float32", "shape": list(vectors.shape)}]
        with tempfile.TemporaryFile() as fd:
            fd.write(vectors.tobytes())
            fd.flush()
            for _ in range(10):
                answer = worker.answer(request, [fd.fileno()])
                self.assertTrue(answer["ok"], answer)
                if "need" not in answer:
                    return answer
                need = answer["need"]
                available = worker.op_clear(need, {"key": frame, "before": around, "after": around})
                request["known"][need["name"]] = available["span"]
        self.fail("the worker never finished the fill")

    def assert_exact_first_slot(self, result, start, end):
        self.assertEqual(result["short"], [])
        self.assertEqual([c["beat"] for c in result["clips"]], ["first/1", "last/1"])
        shot = result["clips"][0]
        self.assertEqual((shot["slot"], shot["share"]), ([0.0, 2.0], 2.0))
        self.assertGreaterEqual(shot["start"], start)
        self.assertLessEqual(shot["end"], end)
        self.assertNotIn("slow", shot)

    def test_exact_span_fills_pinned_and_unpinned_slots(self):
        for pinned in (True, False):
            with self.subTest(pinned=pinned):
                self.assert_exact_first_slot(self.filled(request_for(6.2, 8.2, pinned=pinned)), 6.2, 8.2)

    def test_exact_span_between_splice_boundaries_stays_inside(self):
        result = self.filled(request_for(6.2, 8.2, pinned=True, joined=True))
        self.assert_exact_first_slot(result, 6.2, 8.2)

    def test_real_fractional_and_one_frame_shortfalls_are_not_rounded_up(self):
        for seconds in (0.5 / 30, 1.0 / 30):
            with self.subTest(seconds=seconds):
                end = 8.2 - seconds
                result = self.filled(request_for(6.2, end, pinned=True))
                self.assertEqual(result["short"], [[1, 1, 0.0, 2.0, 1]])
                self.assertEqual(round(result["clips"][0]["share"] * 30), 59)
                self.assertLessEqual(result["clips"][0]["end"], end)

    def test_frame_availability_uses_nonnegative_counts(self):
        self.assertEqual(fill._source_frames(6.2, 6.2, 30), 0)
        self.assertEqual(fill._source_frames(6.2, 6.1, 30), 0)
        self.assertEqual(fill._source_frames(16_383.1, 16_385.1, 30), 60)
        self.assertEqual(fill._source_frames(16_383.1, 16_385.099, 30), 59)
