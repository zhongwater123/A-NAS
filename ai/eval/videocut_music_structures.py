"""Analyses songs with the music Worker for VideoCut's built-in catalog (development machine).

scripts/videocut-catalog.py builds the catalog from one folder per song with
its audio file and a structure-<name>.json. Songs that come without one are
analysed here the way VideoCut analyses an imported song: each through a
Worker of its own (eval.videocut_music_allin1.analyse). For each song
<name>.<ext> directly under SONGS, OUT gets <name>/ with a copy of the song
and structure-<name>.json: the Worker's model, tempo, beats, downbeats and
sections. A song whose structure is already in OUT is skipped, so a run that
stopped goes on where it left off. A song that cannot be analysed prints a
line with its error and the run goes on; the run then exits non-zero naming
those songs. Two songs with one name and different extensions stop the run
before it starts. Songs and structures stay out of the repository
(docs/runbooks/install-videocut-catalog.md).

Run it with the music runtime's Python (scripts/build-videocut-music-runtime.sh), from ai/:

    python -m eval.videocut_music_structures SONGS OUT \\
      --allin1 MODELS/allin1 --allin1-manifest ../deploy/models/allin1-harmonix-all.json \\
      --demucs MODELS/demucs --demucs-manifest ../deploy/models/htdemucs.json
"""

import argparse
import json
import shutil
import subprocess
import sys
from collections import Counter
from pathlib import Path

from eval.videocut_music_allin1 import analyse

AUDIO = {".mp3", ".m4a", ".wav", ".flac"}
# The model VideoCut records for a structure (videocutcompute.Structure).
MODEL = "harmonix-all"


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("songs")
    parser.add_argument("out")
    for name in ("allin1", "allin1-manifest", "demucs", "demucs-manifest"):
        parser.add_argument(f"--{name}", required=True)
    parser.add_argument("--python", default=sys.executable)
    parser.add_argument("--ffmpeg", default="ffmpeg")
    parser.add_argument("--threads", type=int, default=0)
    args = parser.parse_args()
    out = Path(args.out)
    # macOS leaves ._<name> beside a song copied off its disks.
    songs = sorted(p for p in Path(args.songs).iterdir()
                   if p.suffix.lower() in AUDIO and not p.name.startswith("._") and p.is_file())
    # A song's folder and structure are named by its stem: two files with one
    # stem would share them, and the second would pass as analysed.
    stems = Counter(song.stem for song in songs)
    if twice := sorted(stem for stem, n in stems.items() if n > 1):
        sys.exit(f"keep one file of each: {', '.join(twice)}")
    failed = []
    for song in songs:
        folder = out / song.stem
        structure = folder / f"structure-{song.stem}.json"
        if structure.exists():
            print(json.dumps({"song": song.stem, "skipped": True}, ensure_ascii=False), flush=True)
            continue
        try:
            answer, seconds, peak, duration = analyse(args, song)
        except (OSError, RuntimeError, subprocess.CalledProcessError) as error:
            # One song that cannot be analysed does not hold up the rest.
            detail = error.stderr.decode(errors="replace")[-500:] if isinstance(error, subprocess.CalledProcessError) else ""
            print(json.dumps({"song": song.stem, "error": f"{error} {detail}".strip()}, ensure_ascii=False), flush=True)
            failed.append(song.name)
            continue
        folder.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(song, folder / song.name)
        body = {"model": MODEL, **{k: answer[k] for k in ("bpm", "beats", "downbeats", "segments")}}
        partial = structure.with_suffix(".json.partial")
        partial.write_text(json.dumps(body, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        partial.replace(structure)
        print(json.dumps({"song": song.stem, "duration": round(duration, 1), "bpm": answer["bpm"],
                          "seconds": round(seconds, 1), "peakMiB": round(peak / 2**20),
                          "sections": " ".join(s["label"] for s in answer["segments"])}, ensure_ascii=False), flush=True)
    if failed:
        sys.exit(f"not analysed: {', '.join(failed)}")


if __name__ == "__main__":
    main()
