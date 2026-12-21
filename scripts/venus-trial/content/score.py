"""Render original instrumentals and build a standalone trial catalog.

Run from the checkout: python3 scripts/venus-trial/content/score.py /new/path/catalog
Requires NumPy and ffprobe. Keep the output outside the checkout.
"""
import json
import subprocess
import sys
import tempfile
import wave
from pathlib import Path

import numpy as np

RATE = 44100
# id, title, mood, tempo pin, bpm, tonic (MIDI), chord roots and two-bar motif
# in major scale steps. A dash is a rest; each character lasts an eighth note.
SCORES = (
    ("ridge", "山风来信", "欢快", "fast", 120, 62, "051430", "024-2-47-5421-20"),
    ("pine", "松林小径", "轻松", "medium", 100, 60, "305140", "2-40-245-72-10--"),
    ("stars", "星河入梦", "静谧", "slow", 80, 65, "521340", "4--2-10-2---4-5-"),
    ("foam", "白浪追光", "动感", "", 144, 57, "534040", "505-4-50-24-7412"),
    ("lake", "湖畔晨雾", "自然", "", 90, 62, "130540", "1-34-5--4-2--10-"),
    ("oranges", "橘子汽水", "欢快", "", 135, 60, "031450", "-2472-42-1-35-10"),
    ("porch", "檐下的雨", "轻松", "", 108, 58, "203140", "2-40-12-31-24-2-"),
    ("lanterns", "夜行灯", "静谧", "", 75, 63, "503140", "5---24-0--1-2-0-"),
    ("swifts", "燕过原野", "自然", "", 96, 65, "430150", "42-1-2-054-2-1--"),
)
SECTIONS = (("intro", 2), ("verse", 6), ("chorus", 4), ("outro", 2))
SCALE = (0, 2, 4, 5, 7, 9, 11)


def waveform(pcm):
    """Normalized stereo RMS, in equal windows of approximately 50 ms."""
    count = max(1, round(len(pcm) * 20 / RATE))
    edges = np.linspace(0, len(pcm), count + 1, dtype=int)
    power = np.square(pcm, dtype=np.float64).mean(axis=1)
    rms = np.sqrt(np.add.reduceat(power, edges[:-1]) / np.diff(edges))
    return (rms / (rms.max() or 1)).round(4).tolist()


def render(folder, score):
    slug, title, mood, tempo, bpm, tonic, roots, motif = score
    beat = 60 / bpm
    beats = 4 * sum(bars for _, bars in SECTIONS)
    track = np.zeros((round(RATE * beats * beat), 2))
    rng = np.random.default_rng(tonic * bpm)

    def mix(at, sound, gain, pan=0):
        start = round(at * beat * RATE)
        chunk = track[start:start + len(sound)]
        chunk += sound[:len(chunk), None] * (gain * np.sqrt([1 - pan, 1 + pan]))

    def note(at, degree, length, gain, pan=0, voice="keys"):
        octave, step = divmod(degree, 7)
        hz = 440 * 2 ** ((tonic + 12 * octave + SCALE[step] - 69) / 12)
        t = np.arange(round(length * beat * RATE)) / RATE
        phase = 2 * np.pi * hz * t
        release = np.minimum(1, (length * beat - t) / 0.1)
        if voice == "pad":
            sound = np.sin(phase * 1.002) + 0.7 * np.sin(phase * 0.998)
            sound *= np.minimum(t * 3, 1) * np.minimum(1, (length * beat - t) * 2)
        elif voice == "bass":
            sound = (np.sin(phase) + 0.24 * np.sin(phase * 2)) * np.exp(-t * 1.4)
        else:
            # Plucked keys with a short metallic attack and a softer sustained body.
            attack = (0.43 * np.sin(2.001 * phase) + 0.19 * np.sin(3.01 * phase)) * np.exp(-6 * t)
            sound = (np.sin(phase) + attack) * np.exp(-t * (2.1 + bpm / 110))
        mix(at, sound * release * np.minimum(1, t * 125), gain, pan)

    t = np.arange(RATE // 3) / RATE
    kick = np.sin(2 * np.pi * (52 * t + 2 * (1 - np.exp(-35 * t)))) * np.exp(-17 * t)
    noise = rng.normal(size=len(t) + 1)
    hat = np.diff(noise) * np.exp(-65 * t)
    rim = (np.diff(noise) * 0.35 + np.sin(1210 * t)) * np.exp(-23 * t)
    drums = {"静谧": 0.08, "轻松": 0.5, "欢快": 0.85, "动感": 1, "自然": 0.3}[mood]
    for bar, chord in enumerate(roots[:2] + roots + roots[:4] + "40"):
        start, root = 4 * bar, int(chord)
        chorus = 8 <= bar < 12
        for i, offset in enumerate((0, 2, 4, 8)):
            note(start, root + offset - 7, 4.5, 0.065, (-0.55, 0.4, 0.5, -0.4)[i], "pad")
        note(start, root - 14, 3.7, 0.33, voice="bass")
        if bar == 13:
            note(start, 7, 4, 0.31)
            break
        for n, value in enumerate(motif[8 * (bar % 2):8 * (bar % 2 + 1)]):
            at = start + n * 0.5
            if value != "-" and (bar >= 2 or n % 2 == 0):
                degree = int(value) + (7 if chorus else 0)
                note(at, degree, 2, 0.34 if n % 2 == 0 else 0.24, 0.12)
            if n % 2 == 0 or chorus:
                note(at, root - 7 + (0, 4, 2, 4, 7, 4, 8, 4)[n], 1.6, 0.14, -0.38)
            if 2 <= bar < 12:
                strength = drums * (1 if chorus else 0.78)
                mix(at, hat, strength * (0.04 if n % 2 else 0.018), 0.48)
                if n in (0, 4) or (chorus and n == 7):
                    mix(at, kick, strength * 0.48)
                if n in (2, 6):
                    mix(at, rim, strength * 0.19, -0.12)

    for delay, level in ((0.75, 0.14), (1.5, 0.07)):
        samples = round(delay * beat * RATE)
        track[samples:] += track[:-samples, ::-1] * level
    track[-RATE:] *= np.linspace(1, 0, RATE)[:, None]
    track = np.tanh(track * 1.2)
    pcm = np.rint(track * (28500 / np.max(np.abs(track)))).astype("<i2")
    with wave.open(str(folder / (slug + ".wav")), "wb") as audio:
        audio.setparams((2, 2, RATE, 0, "NONE", ""))
        audio.writeframes(pcm.tobytes())

    # Use the composition's own beat grid, not inferred beats from a recording.
    times = [round(i * beat, 4) for i in range(beats + 1)]
    segments = []
    pos = 0
    for label, bars in SECTIONS:
        end = pos + bars * 4
        segments.append({"label": label, "start": times[pos], "end": times[end]})
        pos = end
    structure = {"model": "venus-score-v1", "bpm": bpm, "beats": times[:-1],
                 "downbeats": times[:-1:4], "segments": segments}
    (folder / "structure-score.json").write_text(json.dumps(structure), encoding="utf-8")
    entry = {"id": slug, "dir": slug, "title": title, "mood": mood, "tempo": tempo,
             "pinned": bool(tempo), "highlightStart": times[32]}
    return entry, waveform(pcm)


def main(out):
    if out.exists():
        raise FileExistsError(out)
    builder = Path(__file__).resolve().parents[2] / "videocut-catalog.py"
    out.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=out.parent) as tmp:
        root = Path(tmp)
        songs = []
        curves = {}
        for score in SCORES:
            folder = root / score[0]
            folder.mkdir()
            entry, curves[score[0]] = render(folder, score)
            songs.append(entry)
        listed = root / "list.json"
        listed.write_text(json.dumps({"default": "ridge", "songs": songs}), encoding="utf-8")
        subprocess.run([sys.executable, builder, root, listed, root / "catalog"], check=True)
        manifest = root / "catalog" / "catalog.json"
        catalog = json.loads(manifest.read_text(encoding="utf-8"))
        for song in catalog["songs"]:
            song["energy"] = curves[song["id"]]
        manifest.write_text(json.dumps(catalog, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        (root / "catalog").rename(out)


if __name__ == "__main__":
    main(Path(sys.argv[1]))
