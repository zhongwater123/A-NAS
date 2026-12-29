#!/usr/bin/env python3
"""Builds VideoCut's built-in song catalog from songs analysed offline.

The songs are licensed for the NAS, not the public repository
(scripts/check-no-songs.sh), so the catalog is built on the development
machine and installed beside VideoCut's store
(docs/runbooks/install-videocut-catalog.md). SONGS holds one folder per song with its
audio file and allin1's structure-<name>.json; LIST names the songs to take,
as JSON:

    {"default": "forever",
     "songs": [{"dir": "keshi-Forever", "id": "forever", "title": "Forever",
                "mood": "静谧", "tempo": "slow", "pinned": true}]}

"highlightStart" may give a highlight a person checked. OUT gets catalog.json
and each song's file as <id><extension>; VideoCut checks the rest when it
opens the catalog (internal/videocut/domain/venuscatalog.go).

Each song also gets "energy", how loud it is every tenth of a second, 0 to 1:
the waveform of the film page. --energy measures the songs of a catalog built
before it had them, and writes its catalog.json again. A VideoCut older than
"energy" refuses the catalog: update VideoCut first.

Usage: scripts/videocut-catalog.py SONGS LIST OUT
       scripts/videocut-catalog.py --energy CATALOG
"""

import json
import math
import shutil
import subprocess
import sys
from pathlib import Path

AUDIO = {".mp3", ".m4a", ".wav", ".flac"}
KEYS = {"dir", "id", "title", "mood", "tempo", "pinned", "highlightStart"}
# A window of a tenth of a second.
ENERGY = "aformat=sample_rates=8000:channel_layouts=mono,asetnsamples=n=800,astats=metadata=1:reset=1,"
ENERGY += "ametadata=print:key=lavfi.astats.Overall.RMS_level:file=-"


def duration(path: Path) -> float:
    out = subprocess.check_output(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", str(path)]
    )
    return round(float(out), 3)


def energy(path: Path) -> list[float]:
    """The song's RMS level every tenth of a second over its whole length, 1 the loudest."""
    out = subprocess.check_output(
        ["ffmpeg", "-v", "error", "-nostdin", "-i", str(path), "-map", "0:a:0", "-af", ENERGY, "-f", "null", "-"], text=True
    )
    # Digital silence is -inf dB, which 10 ** makes 0.
    levels = [10 ** (float(line.partition("=")[2]) / 20) for line in out.splitlines() if "RMS_level=" in line]
    loudest = max(levels, default=0)
    if not math.isfinite(loudest) or loudest <= 0:
        sys.exit(f"{path}: has no sound to measure")
    return [round(level / loudest, 3) for level in levels]


def write(out: Path, catalog: dict) -> None:
    (out / "catalog.json").write_text(json.dumps(catalog, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    print(f"{out / 'catalog.json'}: {len(catalog['songs'])} songs")


def song(songs: Path, out: Path, entry: dict) -> dict:
    unknown = set(entry) - KEYS
    if unknown:
        sys.exit(f"{entry.get('id')}: unknown keys {sorted(unknown)}")
    folder = songs / entry["dir"]
    audio = [p for p in folder.iterdir() if p.suffix.lower() in AUDIO and p.is_file()]
    structures = list(folder.glob("structure-*.json"))
    if len(audio) != 1 or len(structures) != 1:
        sys.exit(f"{folder}: needs one audio file and one structure-*.json, has {len(audio)} and {len(structures)}")
    structure = json.loads(structures[0].read_text(encoding="utf-8"))
    structure.pop("song", None)
    file = entry["id"] + audio[0].suffix.lower()
    shutil.copyfile(audio[0], out / file)
    built = {
        "id": entry["id"],
        "title": entry["title"],
        "file": file,
        "duration": duration(audio[0]),
        "mood": entry["mood"],
        "pinned": bool(entry.get("pinned", False)),
        "structure": structure,
        "energy": energy(audio[0]),
    }
    if entry.get("tempo"):
        built["tempo"] = entry["tempo"]
    if "highlightStart" in entry:
        built["highlightStart"] = entry["highlightStart"]
    return built


def main() -> None:
    if len(sys.argv) == 3 and sys.argv[1] == "--energy":
        out = Path(sys.argv[2])
        catalog = json.loads((out / "catalog.json").read_text(encoding="utf-8"))
        for entry in catalog["songs"]:
            entry["energy"] = energy(out / entry["file"])
        write(out, catalog)
        return
    if len(sys.argv) != 4:
        sys.exit(__doc__[__doc__.index("Usage:") :].strip())
    songs, listed, out = Path(sys.argv[1]), json.loads(Path(sys.argv[2]).read_text(encoding="utf-8")), Path(sys.argv[3])
    out.mkdir(parents=True, exist_ok=True)
    catalog = {"songs": [song(songs, out, entry) for entry in listed["songs"]]}
    if listed.get("default"):
        catalog["default"] = listed["default"]
    write(out, catalog)


if __name__ == "__main__":
    main()
