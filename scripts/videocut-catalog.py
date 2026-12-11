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

Usage: scripts/videocut-catalog.py SONGS LIST OUT
"""

import hashlib
import json
import shutil
import subprocess
import sys
from pathlib import Path

AUDIO = {".mp3", ".m4a", ".wav", ".flac"}
KEYS = {"dir", "id", "title", "mood", "tempo", "pinned", "highlightStart"}


def duration(path: Path) -> float:
    out = subprocess.check_output(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", str(path)]
    )
    return round(float(out), 3)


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
    with audio[0].open("rb") as source:
        digest = hashlib.sha256()
        for block in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(block)
        sha256 = digest.hexdigest()
    shutil.copyfile(audio[0], out / file)
    built = {
        "id": entry["id"],
        "title": entry["title"],
        "file": file,
        "sha256": sha256,
        "duration": duration(audio[0]),
        "mood": entry["mood"],
        "pinned": bool(entry.get("pinned", False)),
        "structure": structure,
    }
    if entry.get("tempo"):
        built["tempo"] = entry["tempo"]
    if "highlightStart" in entry:
        built["highlightStart"] = entry["highlightStart"]
    return built


def main() -> None:
    if len(sys.argv) != 4:
        sys.exit(__doc__.strip().splitlines()[-1])
    songs, listed, out = Path(sys.argv[1]), json.loads(Path(sys.argv[2]).read_text(encoding="utf-8")), Path(sys.argv[3])
    out.mkdir(parents=True, exist_ok=True)
    catalog = {"songs": [song(songs, out, entry) for entry in listed["songs"]]}
    if listed.get("default"):
        catalog["default"] = listed["default"]
    (out / "catalog.json").write_text(json.dumps(catalog, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    print(f"{out / 'catalog.json'}: {len(catalog['songs'])} songs")


if __name__ == "__main__":
    main()
