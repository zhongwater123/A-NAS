"""The compute Worker's music operation (ai/anas_montage/music_ops.py): the excerpt around the first chorus and its slots
on the bar lines, the loudest section when no chorus is found, a start the member dragged, and why a song cannot be used
(docs/specs/montage-center.md, 配乐)."""

import itertools
import unittest

from tests.test_montage_worker import RUNTIME, ask

if RUNTIME:
    import numpy as np


def song(bar=2.0, bars=100, layout=None, loud="chorus"):
    """A structure with a downbeat every bar seconds, its sections in bars, and its loudness: loud ones 6 dB louder."""
    layout = layout or [("start", 0, 0), ("intro", 0, 8), ("verse", 8, 24), ("chorus", 24, 40), ("verse", 40, 56),
                        ("chorus", 56, 72), ("bridge", 72, 84), ("chorus", 84, 96), ("outro", 96, bars), ("end", bars, bars)]
    times = np.arange(int(bar * bars * 22050 / 512) + 1) * 512 / 22050
    loudness = np.full(len(times), 0.1, np.float32)
    for label, a, b in layout:
        if label == loud:
            loudness[(times >= bar * a) & (times < bar * b)] = 0.2
    return {"bpm": 120, "beats": [bar * k / 4 for k in range(4 * bars + 1)], "downbeats": [bar * k for k in range(bars + 1)],
            "segments": [{"start": bar * a, "end": bar * b, "label": label} for label, a, b in layout]}, loudness


def excerpt(structure, loudness, start=None, target=90):
    return ask("music", {"loudness": loudness}, structure=structure, target=target, start=start, song="测试歌")


def part(level, label, *cuts, **more):
    slots = [list(slot) for slot in itertools.pairwise(cuts)]
    return {"start": cuts[0], "end": cuts[-1], "level": level, "label": label, "slots": slots, **more}


@unittest.skipUnless(RUNTIME, "NumPy and Pillow are in the AI runtime")
class MusicTest(unittest.TestCase):
    maxDiff = None

    def assert_excerpt(self, answer, structure, start, end, *parts, chorus=True):
        self.assertEqual(answer, {"ok": True, "song": "测试歌", "tempo": 120, "bar": 2.0, "structure": structure["segments"],
                                  "excerpt": [start, end], "seconds": end - start, "parts": list(parts), "chorus": chorus})

    def test_the_default_excerpt_holds_the_first_chorus(self):
        structure, loudness = song()
        # A shot takes a bar of the chorus and two of the rest.
        self.assert_excerpt(excerpt(structure, loudness), structure, 16, 112, part("中等", "verse", *range(0, 33, 4)),
                            part("高潮", "chorus", *range(32, 65, 2)), part("中等", "verse", *range(64, 97, 4)))

    def test_sections_are_put_right_first(self):
        # A border off the bar line, a break of a bar and a half, and a "chorus" that builds up to a louder section.
        layout = [("intro", 0, 8.4), ("break", 8.4, 10), ("verse", 10, 24), ("chorus", 24, 40), ("inst", 40, 56),
                  ("outro", 56, 100)]
        structure, loudness = song(layout=layout, loud="inst")
        self.assert_excerpt(excerpt(structure, loudness), structure, 16, 112, part("中等", "verse", *range(0, 33, 4)),
                            part("中等", "build", *range(32, 65, 4), allin1="chorus"),
                            part("高潮", "chorus", *range(64, 97, 2), allin1="inst"))

    def test_no_chorus_takes_the_loudest_section_and_asks_to_listen(self):
        layout = [("intro", 0, 8), ("verse", 8, 24), ("bridge", 24, 40), ("solo", 40, 56), ("inst", 56, 72), ("outro", 72, 100)]
        structure, loudness = song(layout=layout, loud="solo")
        dragged = excerpt(structure, loudness, start=20)
        self.assertEqual((dragged["excerpt"], dragged["chorus"]), ([20, 110], False))
        answer = excerpt(structure, loudness)
        structure["segments"][3]["label"] = "chorus"
        self.assert_excerpt(answer, structure, 16, 112, part("中等", "verse", *range(0, 33, 4)),
                            part("中等", "bridge", *range(32, 65, 4)), part("高潮", "chorus", *range(64, 97, 2)), chorus=False)

    def test_a_dragged_start_snaps_to_a_downbeat_and_lasts_the_target(self):
        structure, loudness = song()
        # The last section is cut from its end backwards, so that the film's last shot is whole.
        self.assert_excerpt(excerpt(structure, loudness, start=20.7), structure, 20, 110, part("中等", "verse", *range(0, 29, 4)),
                            part("高潮", "chorus", *range(28, 61, 2)), part("中等", "verse", 60, *range(62, 91, 4)))
        self.assertEqual(excerpt(structure, loudness, start=150)["excerpt"], [150, 200])  # to the music's end

    def test_why_a_song_cannot_be_used(self):
        short = [("intro", 0, 4), ("chorus", 4, 12), ("outro", 12, 16)]
        slow = [("intro", 0, 6), ("chorus", 6, 14), ("verse", 14, 30), ("outro", 30, 40)]
        structure, loudness = song()
        for name, (st, rms), start, reason in (
            ("fifteen bars", song(bars=15, layout=[*short[:2], ("outro", 12, 15)]), None, "few_bars"),
            ("sixteen bars of thirty seconds", song(bar=1.875, bars=16, layout=short), None, None),
            ("less than thirty seconds", song(bar=1.8, bars=16, layout=short), None, "no_excerpt"),
            ("two bars of fourteen seconds", song(bar=7.0, bars=40, layout=slow), None, "long_slot"),
            ("two bars of twelve seconds", song(bar=6.0, bars=40, layout=slow), None, None),
            ("a start that leaves too little", (structure, loudness), 180, "no_excerpt"),
            ("a start at the very end", (structure, loudness), 200, "no_excerpt"),
            ("silence", (structure, 0 * loudness), None, "no_excerpt"),
        ):
            with self.subTest(name):
                self.assertEqual(excerpt(st, rms, start).get("unusable"), reason)

    def test_what_is_not_a_song_is_refused(self):
        structure, loudness = song()
        verse = {"start": 0, "end": 9, "label": "verse"}
        for name, changes, rms, more in (
            ("downbeats that go back", {"downbeats": [3.0, 1.0]}, loudness, {}),
            ("downbeats that are no list", {"downbeats": "many"}, loudness, {}),
            ("beats past the longest song", {"beats": [486]}, loudness, {}),
            ("no segments", {"segments": []}, loudness, {}),
            ("a label allin1 has not", {"segments": [{**verse, "label": "drop"}]}, loudness, {}),
            ("a segment that ends before it starts", {"segments": [{**verse, "start": 10}]}, loudness, {}),
            ("a tempo in words", {"bpm": "fast"}, loudness, {}),
            ("loudness that is not a number", {}, np.full(10, np.nan, np.float32), {}),
            ("negative loudness", {}, -loudness, {}),
            ("a start before the song", {}, loudness, {"start": -1}),
            ("a target under thirty seconds", {}, loudness, {"target": 29}),
            ("a target over two and a half minutes", {}, loudness, {"target": 151}),
        ):
            with self.subTest(name):
                self.assertEqual(excerpt({**structure, **changes}, rms, **more)["error"]["code"], "invalid_input")


if __name__ == "__main__":
    unittest.main()
