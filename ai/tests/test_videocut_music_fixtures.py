"""The music comparison CLIs must not pass or replace a report without cases."""

import importlib.util
import json
import os
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest
import wave
from pathlib import Path
from unittest import mock

NUMPY = bool(importlib.util.find_spec("numpy"))
AI = Path(__file__).resolve().parents[1]


@unittest.skipUnless(NUMPY, "music comparisons use NumPy")
class MusicFixturesTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.samples = self.root / "samples"
        self.structures = self.samples / "剪辑对比/规划与成片"
        self.songs = self.root / "songs"
        self.songs.mkdir()
        self.out = self.root / "report.json"
        self.env = {
            **os.environ,
            "HOME": str(self.root),
            "USERPROFILE": str(self.root),
            "ANAS_VIDEOCUT_SONGS": str(self.songs),
            "PYTHONDONTWRITEBYTECODE": "1",
        }
        self.env.pop("ANAS_VIDEOCUT_SAMPLES", None)

    def cli(self, module, *args, **env):
        return subprocess.run(
            [sys.executable, "-m", f"eval.{module}", *args],
            cwd=AI,
            env={**self.env, **env},
            capture_output=True,
            text=True,
            timeout=15,
        )

    def allin1_args(self, structures):
        return [
            "--songs", str(self.songs),
            "--structures", str(structures),
            "--allin1", "not-a-model",
            "--allin1-manifest", "not-a-manifest",
            "--demucs", "not-a-model",
            "--demucs-manifest", "not-a-manifest",
            "--out", str(self.out),
        ]

    def assert_zero_cases_fails(self, result, root, message):
        self.assertEqual(result.returncode, 1, result)
        self.assertEqual(result.stdout, "")
        self.assertIn(str(root), result.stderr)
        self.assertIn(message, result.stderr)
        self.assertNotIn("Traceback", result.stderr)

    def test_golden_fails_when_default_or_explicit_structure_directory_is_missing(self):
        default = self.root / "A-NAS-datasets/剪辑对比/规划与成片"
        self.assert_zero_cases_fails(self.cli("videocut_music_golden"), default, "Cannot read")
        actual = self.cli("videocut_music_golden", ANAS_VIDEOCUT_SAMPLES=str(self.samples))
        self.assert_zero_cases_fails(actual, self.structures, "Cannot read")

    def test_golden_fails_when_the_directory_has_no_structure_files(self):
        self.structures.mkdir(parents=True)
        (self.structures / "music-previous.json").write_text("{}", encoding="utf-8")
        actual = self.cli("videocut_music_golden", ANAS_VIDEOCUT_SAMPLES=str(self.samples))
        self.assert_zero_cases_fails(actual, self.structures, "structure-*.json")

    def test_allin1_missing_and_empty_preserve_existing_report(self):
        old = b'{"results":[{"song":"last checked"}]}\n'
        self.out.write_bytes(old)
        for exists in (False, True):
            with self.subTest(exists=exists):
                if exists:
                    self.structures.mkdir(parents=True)
                actual = self.cli("videocut_music_allin1", *self.allin1_args(self.structures))
                self.assert_zero_cases_fails(actual, self.structures, "No music structures" if exists else "Cannot read")
                self.assertEqual(self.out.read_bytes(), old)

    def test_allin1_nonmatching_filter_does_not_create_a_report(self):
        self.structures.mkdir(parents=True)
        (self.structures / "structure-tone.json").write_text("{}", encoding="utf-8")
        args = [*self.allin1_args(self.structures), "--only", "other"]
        actual = self.cli("videocut_music_allin1", *args)
        self.assert_zero_cases_fails(actual, self.structures, "--only 'other'")
        self.assertFalse(self.out.exists())
        old = b'{"results":[{"song":"last checked"}]}\n'
        self.out.write_bytes(old)
        self.assert_zero_cases_fails(self.cli("videocut_music_allin1", *args), self.structures, "--only 'other'")
        self.assertEqual(self.out.read_bytes(), old)

    def test_unreadable_structure_directory_gives_the_path(self):
        self.structures.mkdir(parents=True)
        self.structures.chmod(0)
        self.addCleanup(self.structures.chmod, 0o700)
        if os.access(self.structures, os.R_OK | os.X_OK):
            self.skipTest("the test user can still read the directory")
        actual = self.cli("videocut_music_golden", ANAS_VIDEOCUT_SAMPLES=str(self.samples))
        self.assert_zero_cases_fails(actual, self.structures, "Cannot read")
        actual = self.cli("videocut_music_allin1", *self.allin1_args(self.structures))
        self.assert_zero_cases_fails(actual, self.structures, "Cannot read")
        self.assertFalse(self.out.exists())

    def test_directory_named_like_a_structure_does_not_count_as_a_case(self):
        (self.structures / "structure-folder.json").mkdir(parents=True)
        actual = self.cli("videocut_music_golden", ANAS_VIDEOCUT_SAMPLES=str(self.samples))
        self.assert_zero_cases_fails(actual, self.structures, "structure-folder.json")

    def test_help_needs_no_corpus_or_model_configuration(self):
        for module in ("videocut_music_golden", "videocut_music_allin1"):
            with self.subTest(module=module):
                actual = self.cli(module, "--help")
                self.assertEqual(actual.returncode, 0, actual)
                self.assertIn("usage:", actual.stdout)
                self.assertEqual(actual.stderr, "")

    @unittest.skipUnless(shutil.which("ffmpeg"), "golden comparison decodes audio using FFmpeg")
    def test_one_synthetic_golden_case_still_compares_successfully(self):
        self.structures.mkdir(parents=True)
        song = {
            "song": "tone",
            "bpm": 120,
            "beats": [i / 2 for i in range(89)],
            "downbeats": list(range(0, 45, 2)),
            "segments": [
                {"start": 0, "end": 8, "label": "intro"},
                {"start": 8, "end": 32, "label": "chorus"},
                {"start": 32, "end": 44, "label": "outro"},
            ],
        }
        (self.structures / "structure-tone.json").write_text(json.dumps(song), encoding="utf-8")
        with wave.open(str(self.songs / "tone.wav"), "wb") as output:
            output.setparams((1, 2, 22050, 0, "NONE", "not compressed"))
            output.writeframes(struct.pack("<hhhh", 0, 8192, 0, -8192) * (22050 * 44 // 4))
        actual = self.cli("videocut_music_golden", ANAS_VIDEOCUT_SAMPLES=str(self.samples))
        self.assertEqual(actual.returncode, 0, actual)
        self.assertIn("tone: excerpt", actual.stdout)
        self.assertIn("Worker same", actual.stdout)

        kept = self.structures / "music-tone.json"
        kept.write_text(json.dumps({"excerpt": [0, 1], "seconds": 1, "parts": []}), encoding="utf-8")
        mismatch = self.cli("videocut_music_golden", ANAS_VIDEOCUT_SAMPLES=str(self.samples))
        self.assertEqual(mismatch.returncode, 1, mismatch)
        self.assertIn("music file DIFFERENT", mismatch.stdout)

    def test_allin1_keeps_an_explicit_nonempty_subset(self):
        from eval import videocut_music_allin1

        self.structures.mkdir(parents=True)
        reference = {
            "bpm": 120,
            "beats": [0, 0.5],
            "downbeats": [0],
            "segments": [{"start": 0, "end": 2, "label": "verse"}],
        }
        for name in ("skip", "selected"):
            (self.structures / f"structure-{name}.json").write_text(json.dumps(reference), encoding="utf-8")
            (self.songs / f"{name}.wav").touch()
        simulated = {**reference, "seconds": 0.1, "stages": "synthetic"}
        args = ["videocut_music_allin1", *self.allin1_args(self.structures), "--only", "selected"]
        with (
            mock.patch.object(sys, "argv", args),
            mock.patch.object(videocut_music_allin1, "analyse", return_value=(simulated, 0.2, 4096, 2)) as analyse,
            mock.patch("builtins.print"),
        ):
            videocut_music_allin1.main()
        self.assertEqual(analyse.call_count, 1)
        self.assertEqual(analyse.call_args.args[1], self.songs / "selected.wav")
        self.assertEqual([row["song"] for row in json.loads(self.out.read_bytes())["results"]], ["selected"])
