"""The four tiers of a card whose lens was blocked (anas_videocut.algo.occlusion, docs/specs/videocut-occlusion.md)."""

import json
import unittest
from pathlib import Path

from anas_videocut.algo import occlusion


def card(seen, *items):
    """A v3 description that saw the key frames numbered in seen and lists items as (image, occluded, by)."""
    return {"seen": list(seen), "occlusion": [{"image": i, "occluded": o, "by": b} for i, o, b in items]}


class OcclusionTest(unittest.TestCase):
    def test_tiers(self):
        cases = [
            (card(range(1, 4)), "正常", [], []),
            (card(range(1, 4), (2, "边缘", "手指")), "降级", [], [2]),
            (card(range(1, 4), (2, "大部分", "手指")), "废片段", [2], []),
            (card(range(1, 4), (1, "大部分", "衣服"), (3, "大部分", "衣服")), "废片", [1, 3], []),
            # Exactly half is not more than half.
            (card(range(1, 5), (1, "大部分", "衣服"), (2, "大部分", "衣服")), "废片段", [1, 2], []),
            (card(range(1, 5), (1, "大部分", "衣服"), (2, "大部分", "衣服"), (3, "边缘", "手")), "废片段", [1, 2], [3]),
        ]
        for description, name, blocked, edge in cases:
            with self.subTest(description=description):
                self.assertEqual(occlusion.tier(description),
                                 {"tier": name, "blocked": blocked, "edge": edge, "rules": occlusion.RULES})

    def test_what_is_part_of_the_scene_is_no_occlusion(self):
        for by in ("车窗", "舷窗窗框", "机翼", "螺旋桨", "船身", "栏杆", "车体", "车身", "旋翼", "玻璃反光", "影子",
                   "阴影", "气泡", "云"):
            with self.subTest(by=by):
                self.assertEqual(occlusion.tier(card(range(1, 4), (1, "大部分", by), (2, "大部分", by)))["tier"], "正常")
        # Water drops and fog on the lens are.
        for by in ("水滴", "镜头起雾", "雾气"):
            with self.subTest(by=by):
                self.assertEqual(occlusion.tier(card(range(1, 4), (1, "大部分", by)))["tier"], "废片段")
        # The words match anywhere in it: a finger beside a window counts for nothing (the spec's known risk).
        self.assertEqual(occlusion.tier(card(range(1, 4), (1, "大部分", "手指和车窗")))["tier"], "正常")

    def test_a_frame_written_twice_takes_the_heavier(self):
        for items in (((2, "边缘", "手指"), (2, "大部分", "手指")), ((2, "大部分", "手指"), (2, "边缘", "手指"))):
            with self.subTest(items=items):
                self.assertEqual(occlusion.tier(card(range(1, 4), *items))["blocked"], [2])
        # A filtered answer weighs nothing beside a real one.
        self.assertEqual(occlusion.tier(card(range(1, 4), (2, "大部分", "车窗"), (2, "边缘", "手")))["tier"], "降级")

    def test_more_than_half_counts_the_frames_the_model_saw(self):
        # 14 key frames, 11 seen: 6 blocked of the 11 is more than half, though not of the 14.
        seen = [1, 2, 4, 5, 6, 8, 9, 10, 11, 13, 14]
        blocked = card(seen, *[(k, "大部分", "衣服") for k in seen[:6]])
        self.assertEqual(occlusion.tier(blocked)["tier"], "废片")
        # A frame the model never saw is not counted, even if named.
        self.assertEqual(occlusion.tier(card(seen, (3, "大部分", "衣服")))["tier"], "正常")

    def test_a_description_before_v3_has_no_tier(self):
        self.assertIsNone(occlusion.tier({"camera": "地面", "beats": []}))
        self.assertIsNone(occlusion.tier({"occlusion": []}))

    def test_the_shared_sample(self):
        sample = json.loads((Path(__file__).resolve().parents[2] / "internal/photos/testdata/montage-card-v3.json")
                            .read_text(encoding="utf-8"))
        self.assertEqual(occlusion.tier(sample["description"]), sample["tier"])


if __name__ == "__main__":
    unittest.main()
