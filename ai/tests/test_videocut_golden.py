"""Check golden-evaluator diagnostics without decoding or using any real media."""

import contextlib
import importlib.util
import io
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

RUNTIME = importlib.util.find_spec("numpy") is not None

if RUNTIME:
    import numpy as np

    from eval import videocut_golden as golden


@unittest.skipUnless(RUNTIME, "NumPy is in the AI runtime")
class GoldenQualityTest(unittest.TestCase):
    key = "fixture"
    card_ids = ("shake-only", "reason-only", "both", "matching")

    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.card_dir = self.root / golden.CARDS
        self.cut_dir = self.root / golden.CUTS
        folder = self.root / "cache" / f"video-moments-{self.key}" / "input"
        cards, videos, self.measures = {}, {}, {}
        self.video_paths = []
        for name in self.card_ids:
            videos[name] = {"file": f"{name}.fixture"}
            video = self.root / "videos" / videos[name]["file"]
            video.parent.mkdir(parents=True, exist_ok=True)
            video.write_bytes(b"not media; decoder is substituted")
            self.video_paths.append(video)
            cards[name] = {"id": name, "video": name, "start": 0, "end": 2, "times": []}
            self.measures[name] = {"shake": 0.5, "blur": 0, "blurs": [], "blocked": 0, "points": []}
        self.measures["reason-only"].update(shake=6.0, blur=12, blocked=0.5)
        self.write(folder / "index.json", {"videos": videos})
        (folder / "frames.npz").write_bytes(b"not loaded in the diagnostics test")
        self.write(self.card_dir / f"cards-{self.key}.json", cards)
        self.measures_path = self.card_dir / f"quality-{self.key}.json"
        self.write(self.measures_path, self.measures)

    @staticmethod
    def write(path, value):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(value), encoding="utf-8")

    @staticmethod
    def mixed():
        return [
            {"shake": 0.50000001, "reasons": []},
            {"shake": 6.0, "reasons": ["遮挡", "抖动", "模糊"]},
            {"shake": 99.0, "reasons": ["抖动"]},
            {"shake": 0.5, "reasons": []},
        ]

    @staticmethod
    def matched():
        return [
            {"shake": 0.5, "reasons": []},
            {"shake": 6.0, "reasons": ["模糊", "抖动", "遮挡"]},
            {"shake": 0.5, "reasons": []},
            {"shake": 0.5, "reasons": []},
        ]

    def quality(self, answers, hashed):
        with (
            patch.object(golden, "gray_frames", return_value=np.zeros(0, dtype=np.uint8)) as decode,
            patch.object(golden.worker, "op_quality", side_effect=answers),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            return golden.quality_case(self.root, self.key, self.key, hashed), decode.call_count

    def test_keeps_counting_after_first_mismatch_and_separates_comparisons(self):
        hashed = set()
        (passed, result), calls = self.quality(self.mixed(), hashed)
        self.assertFalse(passed)
        self.assertEqual(calls, 4)
        self.assertEqual(hashed, set(self.video_paths))
        self.assertEqual(result.splitlines(), [
            "fixture: quality differs for shake-only (first; 3 of 4 cards differ)",
            "fixture: shake differences (2): shake-only, both",
            "fixture: reasons differences (2): reason-only, both",
            "fixture: largest shake difference: both, 0.5 stored, 99.0 measured",
        ])

    def test_no_shake_difference_is_said_when_only_reasons_differ(self):
        answers = self.matched()
        answers[0] = {"shake": 0.5, "reasons": ["抖动"]}
        (passed, result), _ = self.quality(answers, set())
        self.assertFalse(passed)
        self.assertNotIn("largest shake difference", result)

    def test_exact_match_keeps_success_result(self):
        (passed, result), calls = self.quality(self.matched(), set())
        self.assertTrue(passed)
        self.assertEqual(calls, 4)
        self.assertEqual(result, "fixture: shake and quality reasons identical for 4 cards")

    def test_incomplete_quality_fixture_is_still_failure_without_decoding(self):
        del self.measures["matching"]
        self.write(self.measures_path, self.measures)
        hashed = set()
        result, calls = self.quality([], hashed)
        self.assertEqual(result, (False, "fixture: incomplete prototype quality fixtures"))
        self.assertEqual(calls, 0)
        self.assertEqual(hashed, set())

    def test_later_missing_input_is_not_silently_ignored_after_mismatch(self):
        self.video_paths[2].unlink()
        with self.assertRaises(FileNotFoundError) as caught:
            self.quality(self.mixed(), set())
        notes = " ".join(getattr(caught.exception, "__notes__", []))
        self.assertIn("incomplete", notes)
        self.assertIn("shake-only", notes)
        self.assertIn("reason-only", notes)

    def test_wrong_card_id_never_reuses_another_cards_expected_measurements(self):
        path = self.card_dir / f"cards-{self.key}.json"
        cards = golden.load(path)
        cards["matching"]["id"] = "shake-only"
        self.write(path, cards)
        (passed, _), calls = self.quality(self.matched(), set())
        self.assertFalse(passed)
        self.assertEqual(calls, 0)

    def run_main(self, answers):
        self.write(self.cut_dir / f"cut-{self.key}-recut-1.json", {"music": "music.json"})
        for name in ("music.json", f"shots-{self.key}-recut-1.json", f"pick-{self.key}-recut-1.json",
                     f"held-{self.key}.json"):
            self.write(self.cut_dir / name, {})
        for name in ("reviewed.json", "excluded.json"):
            self.write(self.card_dir / name, {})
        printed = io.StringIO()
        with (
            patch.dict(os.environ, {"ANAS_VIDEOCUT_SAMPLES": str(self.root)}),
            patch.object(golden, "CASES", {self.key: self.key}),
            patch.object(golden, "environment", return_value="Fixture OS, FFmpeg 0"),
            patch.object(golden, "cards_case", return_value=(True, "cards passed")),
            patch.object(golden, "fill_case", return_value=(True, "fill passed")),
            patch.object(golden, "gray_frames", return_value=np.zeros(0, dtype=np.uint8)),
            patch.object(golden.worker, "op_quality", side_effect=answers),
            contextlib.redirect_stdout(printed),
            self.assertRaises(SystemExit) as end,
        ):
            golden.main()
        return end.exception.code, printed.getvalue()

    def test_main_keeps_nonzero_exit_on_quality_mismatch(self):
        code, printed = self.run_main(self.mixed())
        self.assertEqual(code, 1)
        self.assertIn("fixture: reasons differences (2): reason-only, both", printed)

    def test_main_keeps_zero_exit_when_all_comparisons_match(self):
        code, printed = self.run_main(self.matched())
        self.assertEqual(code, 0)
        self.assertEqual(printed.splitlines()[0], "Fixture OS, FFmpeg 0")
        self.assertIn("fixture: shake and quality reasons identical for 4 cards", printed)
