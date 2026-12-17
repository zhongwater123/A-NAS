"""The fill's per-call window lookup must preserve overlap, vector order and the next span requested."""

import importlib.util
import unittest

RUNTIME = bool(importlib.util.find_spec("numpy") and importlib.util.find_spec("PIL"))

if RUNTIME:
    import numpy as np

    from anas_montage import worker
    from anas_montage.domain import fill


@unittest.skipUnless(RUNTIME, "NumPy and Pillow are in the AI runtime")
class FillWindowsTest(unittest.TestCase):
    def test_window_rows_keep_duplicates_and_order_even_when_not_grouped_or_sorted(self):
        rows = [("v", 0, 2), ("v", 2, 4), ("v", 2, 4), ("v", 3, 6), ("v", 8, 10), ("z", 2, 4)]
        for windows in (rows, [rows[-1], *rows[:-1]], [*rows[:2], rows[-1], *rows[2:-1]],
                        [("v", 0, 8), ("v", 2, 4)], [("v", 2, 4), ("v", 0, 6)], [([], 0, 2), *rows], []):
            lookup = fill._window_lookup(windows)
            for video in ("v", "z", "missing"):
                for start in range(-1, 11):
                    for end in range(start + 1, 12):
                        expected = [i for i, (v, a, b) in enumerate(windows) if v == video and a < end and b > start]
                        self.assertEqual(lookup({"video": video, "start": start, "end": end}), expected)

    def test_invalid_start_is_refused_just_as_in_a_scan(self):
        rows = [("v", 0.0, 2.0), ("v", 2.0, 4.0)]
        card = {"video": "v", "start": "0", "end": 4}
        with self.assertRaises(TypeError) as scanned:
            fill._window_lookup(rows[::-1])(card)
        with self.assertRaises(TypeError) as indexed:
            fill._window_lookup(rows)(card)
        self.assertEqual(str(indexed.exception), str(scanned.exception))

    def test_windows_are_not_rescanned_for_each_neighbour(self):
        class Rows(list):
            passes = 0

            def __iter__(self):
                self.passes += 1
                return super().__iter__()

        rows = Rows(("v", i, i + 2) for i in range(0, 2000, 2))
        lookup = fill._window_lookup(rows)
        for i in range(0, 1000, 10):
            self.assertEqual(lookup({"video": "v", "start": 2 * i, "end": 2 * i + 2}), [i])
        self.assertLessEqual(rows.passes, 1)

    def test_fill_resumes_with_the_same_tied_neighbours_after_a_blocked_lead(self):
        # "left" and "right" only touch the lead. "a" and "z" in other videos tie for closest:
        # ask for them in card ID order and place the clips in shooting order.
        cards = {}
        for cid, video, start in (("left", "v", 0), ("lead", "v", 4), ("right", "v", 8), ("z", "w", 4), ("a", "x", 4)):
            cards[cid] = {"id": cid, "video": video, "start": start, "end": start + 4, "times": [start + 2],
                          "frames": ["f"], "answer": {"beats": [{"shot_size": "全景", "what": "海"}]}}
        rows = [{"video": c["video"], "start": t, "end": t + 2}
                for c in cards.values() for t in (c["start"], c["start"] + 2)]
        vectors = np.repeat(np.array([[0, 1], [1, 0], [0, 1], [1, 0], [1, 0]], np.float32), 2, axis=0)
        picture = {"beats": ["lead/1"], "shows": "海", "link": ""}
        request = {
            "fps": 30, "rows": rows, "cards": cards, "catalog": list(cards), "known": {},
            "music": {"parts": [{"level": "主歌"}]},
            "planned": {"answer": {"parts": [{"name": "开场", "pictures": [picture]}]},
                        "slots": [[[[0.0, 2.0], [2.0, 4.0]]]]},
            "picked": {"parts": [{"scenes": [{"cards": ["lead"], "query": "海边"}]}]},
        }
        for cid in ("lead", "a", "z"):
            need = worker.op_fill(request, {"vectors": vectors})["need"]
            self.assertEqual(need["name"], f"{cid}/1@4.00-8.00")
            request["known"][need["name"]] = [6, 6] if cid == "lead" else [4, 8]
        answer = worker.op_fill(request, {"vectors": vectors})
        self.assertEqual(answer["short"], [])
        self.assertEqual([(c["card"], c["slot"]) for c in answer["clips"]], [("z", [0, 2]), ("a", [2, 4])])
