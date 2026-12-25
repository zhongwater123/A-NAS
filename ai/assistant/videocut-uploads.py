"""Deletes the pictures a planning attached to its conversation (docs/specs/venus-pick-by-pictures.md, 清理).

Hermes keeps every attached picture in its home's images folder and never prunes it there. For a film picked by its
pictures root's planner attaches the member's key frames to a conversation of the planning instance, and leaves the
names Hermes gave the files in UPLOADS (note_upload in videocut-planner.py). anas-assistant-plan@.service runs this as it
stops, which is once nobody has been connected for a while, so after the round and its background review: as the member and
in the assistant's sandbox, never as root, for the member's own processes may change that folder. Only a name on the list
goes, and only as a name: what the member attached in their own conversations stays.
"""
import json
import os
import re

UPLOADS = "/run/anas-assistant-videocut/round/uploads.json"
# What Hermes calls an attached picture (UPLOAD in videocut-planner.py).
UPLOAD = re.compile(r"upload_[A-Za-z0-9_]{1,64}\.jpe?g")


def listed():
    """The names root's planner left, or none."""
    try:
        with open(UPLOADS, encoding="utf-8") as source:
            names = json.load(source)
    except (OSError, ValueError):
        return []
    return [n for n in names if isinstance(n, str) and UPLOAD.fullmatch(n)] if isinstance(names, list) else []


def forget(home):
    """How many of the listed files were deleted from the images folder of the Hermes home."""
    names, gone = listed(), 0
    if not names:
        return 0
    try:
        folder = os.open(os.path.join(home, "images"), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    except OSError:
        return 0
    try:
        for name in names:
            try:
                os.unlink(name, dir_fd=folder)
            except FileNotFoundError:
                continue  # an earlier stop's
            except OSError as broken:
                print(f"a planning's picture stays: {broken.strerror}")
                continue
            gone += 1
    finally:
        os.close(folder)
    return gone


if __name__ == "__main__":
    print(f"deleted {forget(os.environ['HERMES_HOME'])} picture(s) of plannings")
