"""The two music comparisons (ai/eval/montage_music_golden.py and montage_music_allin1.py) compare the cases they find,
and neither pass nor replace a report without any."""

import contextlib
import io
import json
import os
import shutil
import struct
import sys
import tempfile
import unittest
import wave
from pathlib import Path
from unittest.mock import patch

from tests.test_montage_worker import RUNTIME

if RUNTIME:
    from eval import montage_music_allin1 as allin1, montage_music_golden as golden

MODELS = [f"--{name}=none" for name in ("allin1", "allin1-manifest", "demucs", "demucs-manifest")]


@unittest.skipUnless(RUNTIME, "NumPy and Pillow are in the AI runtime")
class MusicFixturesTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.structures, self.report = self.root / golden.CUTS, self.root / "report.json"
        self.songs = self.root / "songs"
        self.songs.mkdir()

    def structure(self, name, structure):
        self.structures.mkdir(parents=True, exist_ok=True)
        (self.structures / f"structure-{name}.json").write_text(json.dumps(structure), encoding="utf-8")

    def compare(self, tool, *args):
        """The tool's exit code, or the message it fails with, and what it printed."""
        printed, code = io.StringIO(), 0
        samples = {"ANAS_MONTAGE_SAMPLES": str(self.root), "ANAS_MONTAGE_SONGS": str(self.songs)}
        with (patch.object(sys, "argv", ["compare", *args]), patch.dict(os.environ, samples),
              contextlib.redirect_stdout(printed)):
            try:
                tool.main()
            except SystemExit as end:
                code = end.code
        return code, printed.getvalue()

    def compare_allin1(self, *args):
        return self.compare(allin1, f"--songs={self.songs}", f"--structures={self.structures}", f"--out={self.report}", *MODELS, *args)

    def test_a_comparison_without_cases_fails_and_keeps_the_last_report(self):
        self.report.write_text("the last report")

        def fails(message, *only):
            for tool in (self.compare_allin1, lambda: self.compare(golden))[:1 if only else 2]:
                code, printed = tool(*only)
                self.assertIn(message, code)
                self.assertIn(str(self.structures), code)
                self.assertEqual((printed, self.report.read_text()), ("", "the last report"))

        fails("Cannot read")
        self.structures.mkdir(parents=True)
        (self.structures / "music-tone.json").touch()
        fails("No music structures in")
        self.structure("tone", {})
        fails("No music structures matching --only 'other'", "--only=other")
        (self.structures / "structure-folder.json").mkdir()
        fails("structure-folder.json")

    @unittest.skipUnless(shutil.which("ffmpeg"), "golden comparison decodes audio using FFmpeg")
    def test_a_song_is_compared_with_the_eighth_version(self):
        self.structure("tone", {
            "song": "tone", "bpm": 120, "beats": [i / 2 for i in range(89)], "downbeats": list(range(0, 45, 2)),
            "segments": [{"start": 0, "end": 8, "label": "intro"}, {"start": 8, "end": 32, "label": "chorus"},
                         {"start": 32, "end": 44, "label": "outro"}]})
        with wave.open(str(self.songs / "tone.wav"), "wb") as output:
            output.setparams((1, 2, 22050, 0, "NONE", "not compressed"))
            output.writeframes(struct.pack("<hhhh", 0, 8192, 0, -8192) * (22050 * 44 // 4))
        same = "tone: excerpt [0, 44] 44 s, 3 parts, 17 slots; Worker same; chorus True; unusable None; music file "
        self.assertEqual(self.compare(golden), (0, f"{same}none\n"))
        (self.structures / "music-tone.json").write_text(json.dumps({"excerpt": [0, 1], "seconds": 1, "parts": []}))
        self.assertEqual(self.compare(golden), (1, f"{same}DIFFERENT\n"))

    def test_the_songs_asked_for_are_compared_with_allin1(self):
        reference = {"bpm": 120, "beats": [0, 0.5], "downbeats": [0], "segments": [{"start": 0, "end": 2, "label": "verse"}]}
        for name in ("skip", "selected"):
            self.structure(name, reference)
            (self.songs / f"{name}.wav").touch()
        answer = {**reference, "beats": [0, 0.56, 3], "seconds": 0.1, "stages": "synthetic"}
        with patch.object(allin1, "analyse", return_value=(answer, 0.2, 3 << 20, 2)) as analyse:
            self.assertEqual(self.compare_allin1("--only=selected")[0], 0)
        self.assertEqual([call.args[1] for call in analyse.call_args_list], [self.songs / "selected.wav"])
        self.assertEqual(json.loads(self.report.read_text())["results"], [{
            "song": "selected", "duration": 2, "seconds": 0.2, "analysis": 0.1, "peakMiB": 3, "bpm": [120, 120],
            "beatF": 0.8, "downbeatF": 1.0, "boundaryF": 1.0, "sameLabels": 1.0, "stages": "synthetic",
            "structure": {k: answer[k] for k in ("bpm", "beats", "downbeats", "segments")}}])


if __name__ == "__main__":
    unittest.main()
