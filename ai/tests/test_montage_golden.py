"""The golden comparison of the compute Worker (ai/eval/montage_golden.py) on a sample made here: it passes one that
matches, and names what differs in one that does not. Only the decoding is a stand-in's."""

import contextlib
import hashlib
import io
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from tests.test_montage_worker import RUNTIME, noise, tiny_case

if RUNTIME:
    import numpy as np
    from PIL import Image

    from eval import montage_golden as golden

TIMES = [10 / 3, 10.0, 50 / 3]
MATCHES = ["fixture: 4 cards identical", "fixture: 2 clips identical, 3 fill calls, short []",
           "fixture: shake and quality reasons identical for 4 cards"]


@unittest.skipUnless(RUNTIME, "NumPy and Pillow are in the AI runtime")
class GoldenTest(unittest.TestCase):
    def write_sample(self):
        """Four videos of twenty seconds, a card each: c1 is in the film, c2 has a black keyframe, c3 is dark."""
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        film, names = tiny_case(), ("c1", "c2", "c3", "c4")
        self.cards = self.root / golden.CARDS
        self.cuts = self.root / golden.CUTS
        self.cuts.mkdir(parents=True)
        index = self.root / "cache" / "video-moments-fixture" / "0"
        index.mkdir(parents=True)
        windows = [{"start": 2.0 * i, "end": 2.0 * i + 2, "frame": f"{i}.jpg", "flat": False} for i in range(10)]
        keys = [f"{name}/{i}.jpg" for name in names for i in range(10)]
        np.savez(index / "frames.npz", keys=keys, vectors=np.ones((len(keys), 2), np.float32))
        cards = {n: {"id": n, "video": n, "start": 0.0, "end": 20.0, "times": TIMES} for n in names}
        cards["c1"] = {**film["cards"]["c1"], **cards["c1"]}
        fine = {"blur": 2.0, "blurs": [2.0] * 3, "shake": 0.0, "blocked": 0.0, "points": [None] * 3}
        clip = {"card": "c1", "part": 1, "picture": 1}
        for path, value in (
            (index / "index.json", {"videos": {n: {"file": f"{n}.mov", "windows": windows} for n in names}}),
            (self.cards / "cards-fixture.json", cards),
            (self.cards / "quality-fixture.json", {
                "c1": fine, "c2": {**fine, "blur": float("nan"), "blurs": [2.0, 2.0, float("nan")]},
                "c3": {**fine, "points": [0.0] * 3}, "c4": fine}),
            (self.cards / "reviewed.json", {}),
            (self.cards / "excluded.json", {}),
            (self.cuts / "music.json", film["music"]),
            (self.cuts / "shots-fixture-recut-1.json", film["planned"]),
            (self.cuts / "pick-fixture-recut-1.json", {"answer": film["picked"]}),
            (self.cuts / "held-fixture.json", {
                "c1/1@1.33-5.33": [4 / 3, 16 / 3], "c1/2@8.00-12.00": [8.0, 12.0]}),
            (self.cuts / "cut-fixture-recut-1.json", {"music": "music.json", "clips": [
                {**clip, "beats": [1], "start": 8 / 3, "end": 14 / 3, "slot": [0.0, 2.0]},
                {**clip, "beats": [2], "start": 28 / 3, "end": 34 / 3, "slot": [2.0, 4.0]}]}),
        ):
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(json.dumps(value), encoding="utf-8")
        for name in names:
            (self.root / "videos").mkdir(exist_ok=True)
            (self.root / "videos" / f"{name}.mov").write_bytes(name.encode())
            folder = self.cards / "frames" / "fixture" / name
            folder.mkdir(parents=True)
            for instant in ("0003333", "0010000", "0016667"):
                Image.fromarray(noise(144, 256) // (8 if name == "c3" else 1)).save(folder / f"{instant}.jpg", quality=95)

    def run_golden(self):
        """The exit code, the inputs' digests it printed and its results."""
        printed = io.StringIO()

        def still(_video, _start, width, height, end=None):
            """Eight frames of a still video, or a black one."""
            return np.zeros(8 * width * height if end else 16 * width, np.uint8)

        with (patch.dict(os.environ, ANAS_MONTAGE_SAMPLES=str(self.root)),
              patch.multiple(golden, CASES={"fixture": "fixture"}, gray_frames=still),
              contextlib.redirect_stdout(printed), self.assertRaises(SystemExit) as end):
            golden.main()
        lines = printed.getvalue().splitlines()
        return end.exception.code, [x for x in lines if "  " in x], [x for x in lines if "  " not in x]

    def change(self, path, change):
        data = json.loads(path.read_text(encoding="utf-8"))
        change(data)
        path.write_text(json.dumps(data), encoding="utf-8")

    def test_a_sample_that_matches_passes_and_its_inputs_are_named(self):
        self.write_sample()
        code, digests, results = self.run_golden()
        self.assertEqual((code, results), (0, MATCHES))
        self.assertCountEqual(digests, [f"{hashlib.sha256(path.read_bytes()).hexdigest()}  {path.relative_to(self.root)}"
                                        for path in self.root.rglob("*") if path.is_file()])

    def test_what_differs_fails_and_is_named(self):
        for file, change, line, result in (  # the line of a match that the result takes the place of
            ("cut", lambda cut: cut["clips"][1].update(start=9.0), 1, "2 clips against 2; first differing clip [2]"),
            ("cut", lambda cut: cut["clips"].pop(), 1, "2 clips against 1; first differing clip []"),
            ("held", lambda held: held.popitem(), 1, "2 clips identical to the eighth version's fill called directly; "
             "the prototype's cut came from an older run (1 spans it never measured)"),
            ("cards", lambda cards: cards["c4"].update(end=18.0), 0,
             "1 of the prototype's cards are not cut again, first ('c4', 0.0, 18.0)"),
            ("quality", lambda quality: quality.pop("c4"), 2, "incomplete prototype quality fixtures"),
            ("cards", lambda cards: cards["c4"].update(id="c1"), 2, "incomplete prototype quality fixtures"),
        ):
            with self.subTest(result):
                self.write_sample()
                self.change(*self.root.glob(f"剪辑对比/*/{file}-fixture*.json"), change)
                code, _, results = self.run_golden()
                self.assertEqual((code, results), (1, [f"fixture: {result}" if n == line else x for n, x in enumerate(MATCHES)]))

    def test_every_quality_difference_is_counted_also_when_an_input_is_missing(self):
        self.write_sample()

        def differ(quality):
            quality["c1"]["shake"] = 0.5
            quality["c2"]["blur"] = 2.0
            quality["c3"].update(shake=0.1, points=[None] * 3)

        self.change(self.cards / "quality-fixture.json", differ)
        code, _, results = self.run_golden()
        self.assertEqual((code, results[2:]), (1, [
            "fixture: quality differs for c1 (first; 3 of 4 cards differ)", "fixture: shake differences (2): c1, c3",
            "fixture: reasons differences (2): c2, c3"]))
        (self.root / "videos" / "c4.mov").unlink()
        with self.assertRaises(FileNotFoundError) as caught:
            self.run_golden()
        self.assertEqual(caught.exception.__notes__, ["fixture: quality check incomplete at c4", "\n".join(results[2:])])


if __name__ == "__main__":
    unittest.main()
