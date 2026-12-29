"""Check how the song catalog's script measures a song's loudness."""

import array
import importlib.util
import json
import math
import shutil
import subprocess
import sys
import tempfile
import unittest
import wave
from pathlib import Path

SCRIPT = Path(__file__).with_name("videocut-catalog.py")
spec = importlib.util.spec_from_file_location("videocut_catalog", SCRIPT)
catalog = importlib.util.module_from_spec(spec)
spec.loader.exec_module(catalog)

RATE = 44100


def write_song(path, *parts):
    """A stereo WAV of a tone, for each (seconds, amplitude) of parts."""
    samples = array.array("h")
    for seconds, amplitude in parts:
        for i in range(int(seconds * RATE)):
            samples.extend([int(amplitude * math.sin(2 * math.pi * 441 * i / RATE))] * 2)
    if sys.byteorder == "big":
        samples.byteswap()
    with wave.open(str(path), "wb") as out:
        out.setparams((2, 2, RATE, 0, "NONE", "not compressed"))
        out.writeframes(samples.tobytes())


@unittest.skipUnless(shutil.which("ffmpeg"), "ffmpeg measures the loudness")
class EnergyTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))

    def test_a_song_is_measured_every_tenth_of_a_second(self):
        write_song(self.root / "song.wav", (1, 0), (1, 5000), (1, 20000))
        energy = catalog.energy(self.root / "song.wav")
        self.assertEqual(len(energy), 30)
        # A window next to a change of level may hold a little of both.
        for window, level in ((energy[1:9], 0), (energy[11:19], 0.25), (energy[21:29], 1)):
            for value in window:
                self.assertAlmostEqual(value, level, delta=0.02)
        self.assertEqual(max(energy), 1)

    def test_a_silent_song_is_refused(self):
        write_song(self.root / "song.wav", (1, 0))
        with self.assertRaises(SystemExit):
            catalog.energy(self.root / "song.wav")

    def test_an_installed_catalog_gets_its_energy_and_keeps_the_rest(self):
        write_song(self.root / "one.wav", (1, 9000))
        entry = {"id": "one", "title": "一", "file": "one.wav", "duration": 1.0, "structure": {"beats": [0.5]}}
        (self.root / "catalog.json").write_text(json.dumps({"default": "one", "songs": [entry]}), encoding="utf-8")
        subprocess.run([sys.executable, SCRIPT, "--energy", self.root], check=True, capture_output=True)
        written = json.loads((self.root / "catalog.json").read_text(encoding="utf-8"))
        self.assertEqual(len(written["songs"][0].pop("energy")), 10)
        self.assertEqual(written, {"default": "one", "songs": [entry]})


if __name__ == "__main__":
    unittest.main()
