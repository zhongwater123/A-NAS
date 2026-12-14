"""Read one edit hook. Emit its working directory and named paths, NUL-delimited."""

import json
import sys


def targets(event):
    tool = event.get("tool_input", {})
    if isinstance(tool, dict) and "file_path" in tool:
        return [tool["file_path"]]
    patch = tool.get("command", tool.get("patch", tool.get("input", ""))) if isinstance(tool, dict) else tool
    if not isinstance(patch, str) or "*** Begin Patch" not in patch:
        # No path supplied. Only this case may use the checkout's dirty files.
        return [] if event.get("tool_name") != "apply_patch" else None

    paths = []
    for line in patch.split("\n"):
        directive, _, path = line.rstrip("\r").partition(": ")
        if directive in ("*** Add File", "*** Update File", "*** Move to") and path:
            paths.append(path)
    # A deletion-only patch has no remaining file to format.
    return paths or None


if __name__ == "__main__":
    event = json.load(sys.stdin.buffer)
    paths = targets(event)
    if paths is not None:
        fields = [event.get("cwd", ""), *paths]
        if all(isinstance(field, str) and "\0" not in field for field in fields):
            sys.stdout.buffer.write(("\0".join(fields) + "\0").encode("utf-8"))
