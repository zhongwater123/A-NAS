"""The card description's prompt, schema and layout (anas_ai.describe), standard library only."""

import hashlib
import json
import unittest

from anas_ai import describe


class DescribeTest(unittest.TestCase):
    def test_the_prompt_labels_the_frames_and_groups_them_into_beats(self):
        content, schema, spans = describe.request([0, 1.6, 4.2], [1, 1, 2], 6.4)
        text = content[0][1]
        self.assertTrue(text.startswith("下面 3 张图按时间先后取自同一段视频（共 6 秒）"))
        self.assertIn("共 2 张，每张是一个节拍，按时间先后排列：第 1 组：第 1–2 张；第 2 组：第 3 张。", text)
        self.assertIn("车牌等号码不要转写", text)
        self.assertEqual(content[1:], [("text", "第 1 张（第 1 组，第 0 秒）"), ("image", 0),
                                       ("text", "第 2 张（第 1 组，第 2 秒）"), ("image", 1),
                                       ("text", "第 3 张（第 2 组，第 4 秒）"), ("image", 2)])
        self.assertEqual(spans, [[1, 2], [3]])
        beats = schema["properties"]["beats"]
        self.assertEqual((beats["minItems"], beats["maxItems"]), (2, 2))

    def test_a_changed_prompt_or_schema_is_another_template(self):
        # The photo service keeps descriptions by template: with the same one,
        # those of the old prompt would pass for the new prompt's.
        asked = [describe.SYSTEM_PROMPT, *describe.request([0, 1.6, 4.2], [1, 1, 2], 6.4)]
        digest = hashlib.sha256(json.dumps(asked, ensure_ascii=False).encode()).hexdigest()
        self.assertEqual((describe.TEMPLATE, digest[:16]),
                         ("montage-card/v1", "cfb011fafcec129c"))

    def test_an_answer_is_checked_and_its_beats_get_their_frames(self):
        _, schema, spans = describe.request([0, 1, 2], [1, 1, 2], 3)
        answer = {"camera": "船上", "beats": [{"shot_size": "远景", "what": "峡湾"}, {"shot_size": "近景", "what": "栏杆"}],
                  "process": ["出航"], "summary": "长" * (describe.SUMMARY_CHARS + 20), "scene": "峡湾"}
        framed = {**answer, "beats": [{"shot_size": "远景", "what": "峡湾", "frames": [1, 2]},
                                      {"shot_size": "近景", "what": "栏杆", "frames": [3, 3]}]}
        for text in (json.dumps(answer), "```json\n" + json.dumps(answer) + "\n```"):
            self.assertEqual(describe.parse(text, schema, spans), framed)
        beat = answer["beats"][0]
        for change in ({"camera": "海上"}, {"beats": [beat]}, {"beats": [beat] * 3}, {"beats": [{"what": "峡湾"}] * 2},
                       {"beats": [{**beat, "shot_size": "大景"}] * 2}, {"summary": ""}, {"scene": 3},
                       {"summary": "长" * (describe.SUMMARY_CHARS + 21)}, {"process": []}, {"process": "出航"}):
            with self.subTest(change), self.assertRaises(describe.InvalidAnswer):
                describe.parse(json.dumps({**answer, **change}), schema, spans)
        for text in ('{"camera": ', "[]"):
            with self.subTest(text), self.assertRaises(describe.InvalidAnswer):
                describe.parse(text, schema, spans)
        with self.assertRaises(describe.InvalidAnswer):  # one beat too few for the groups, whatever the schema
            describe.parse(json.dumps(answer), schema, [[1], [2], [3]])

    def test_a_card_past_its_budget_keeps_frames_spread_from_its_first_to_its_last(self):
        for offsets, groups, most, expected in (
                ([0, 1.5, 3], [1, 2, 2], 3, ([0, 1, 2], [0, 1.5, 3], [1, 2, 2])),
                ([0, 1.5, 3, 4.5], [1, 2, 2, 3], 3, ([0, 2, 3], [0, 3, 4.5], [1, 2, 3])),
                # A beat that keeps none of its frames is left out, and those after it move up.
                ([0, 1, 2, 3, 4, 5], [1, 2, 3, 3, 4, 4], 3, ([0, 3, 5], [0, 3, 5], [1, 2, 3]))):
            with self.subTest(groups=groups):
                self.assertEqual(describe.fitting(offsets, groups, most), expected)
        # The answer's frames count among the card's, not among those asked about.
        self.assertEqual(describe.numbered({"beats": [{"frames": [1, 2]}, {"frames": [3, 3]}]}, [0, 3, 5]),
                         {"beats": [{"frames": [1, 4]}, {"frames": [6, 6]}]})
        # Every count the protocol takes, down to every budget: as many frames
        # as fit, none twice, the first and the last among them.
        for count in range(describe.FEWEST_FRAMES, describe.MOST_FRAMES + 1):
            for most in range(describe.FEWEST_FRAMES, count):
                kept, _, _ = describe.fitting(list(range(count)), list(range(1, count + 1)), most)
                self.assertEqual((len(kept), kept[0], kept[-1]), (most, 0, count - 1), (count, most))
                self.assertEqual(kept, sorted(set(kept)), (count, most))

    def test_a_layout_is_three_to_twenty_frames_in_order(self):
        for layout in (([0, 1.5, 1.5], [1, 2, 2], 1.5), ([0.5] * 20, [1] * 20, 3)):
            self.assertTrue(describe.valid_layout(*layout), layout)
        offsets, groups = [0, 1, 2], [1, 2, 3]
        for layout in (
                ([0, 1], [1, 2], 2), ([0] * 21, [1] * 21, 1), (offsets, [1, 2], 2), (None, groups, 2),
                ("012", groups, 2), (offsets, None, 2), ([-1, 1, 2], groups, 2), ([0, 2, 1], groups, 2),
                ([0, "1", 2], groups, 2), ([0, True, 2], groups, 2), ([0, 1, float("inf")], groups, float("inf")),
                (offsets, [2, 2, 3], 2), (offsets, [1, 3, 3], 2), (offsets, [1, 2, 1], 2), (offsets, [1, True, 2], 2),
                (offsets, [1.0, 2, 3], 2), (offsets, groups, 1.5), ([0, 0, 0], groups, 0), (offsets, groups, None),
                (offsets, groups, True), (offsets, groups, float("nan")), (offsets, groups, 10**400)):
            with self.subTest(layout):
                self.assertFalse(describe.valid_layout(*layout))


if __name__ == "__main__":
    unittest.main()
