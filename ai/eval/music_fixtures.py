"""Preflight the selected input cases for the two music comparisons."""

from pathlib import Path

STRUCTURES = "structure-*.json"


def music_structures(root: Path, only: str | None = None) -> list[Path]:
    """The requested cases in the original name order; none is not evidence."""
    try:
        paths = sorted(
            path
            for path in root.iterdir()
            if path.match(STRUCTURES) and (not only or only in path.stem.removeprefix("structure-"))
        )
    except OSError as error:
        raise SystemExit(f"Cannot read music structures in {root}: {error.strerror or error}") from None
    if not paths:
        selection = f" matching --only {only!r}" if only else ""
        raise SystemExit(f"No music structures{selection} in {root}; expected {STRUCTURES}")
    for path in paths:
        if not path.is_file():
            raise SystemExit(f"Expected a music structure file at {path}")
    return paths
