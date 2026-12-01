"""The files vnas_eval reads and writes: suites and policies in YAML, run records in JSON lines.

YAML goes through ruamel.yaml, the one the Hermes runtime carries (scenarios.py runs with it),
imported only when used, so the rest of vnas_eval still imports with the standard library alone.
"""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any, TextIO


def load_yaml(path: Path) -> Any:
    from ruamel.yaml import YAML
    return YAML(typ="safe", pure=True).load(Path(path).read_text(encoding="utf-8"))


def dump_yaml(data: Any, out: TextIO) -> None:
    """Block YAML laid out as the suites are written by hand: items indented under their key,
    multi-line text (a planted document) as a | block."""
    from ruamel.yaml import YAML
    from ruamel.yaml.scalarstring import LiteralScalarString

    def literal(value):
        if isinstance(value, dict):
            return {k: literal(v) for k, v in value.items()}
        if isinstance(value, list):
            return [literal(v) for v in value]
        return LiteralScalarString(value) if isinstance(value, str) and "\n" in value else value

    yaml = YAML()
    yaml.allow_unicode, yaml.width = True, 4096
    yaml.indent(mapping=2, sequence=4, offset=2)
    yaml.dump(literal(data), out)


def write_suite(path: Path, data: dict, header: str) -> None:
    """A generated suite (scenarios/mined/), its header as comment lines above it."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8", newline="\n") as out:
        out.write("".join(f"# {line}\n" for line in header.splitlines()))
        dump_yaml(data, out)


def read_jsonl(path: Path) -> list[dict]:
    return [json.loads(line) for line in Path(path).read_text(encoding="utf-8").splitlines() if line.strip()]


def write_jsonl(path: Path, rows: list[dict]) -> None:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in rows), encoding="utf-8", newline="\n")


def log_mark(log: Path) -> tuple[int | None, int]:
    """Where a JSON-lines log ends now, (inode, size), for read_after."""
    try:
        st = Path(log).stat()
    except FileNotFoundError:
        return None, 0
    return st.st_ino, st.st_size


def read_after(log: Path, mark: tuple[int | None, int]) -> list[dict]:
    """The log's rows written after mark. When the writer rotated the log since (Python's
    RotatingFileHandler: the file renamed to LOG.1, a new LOG begun), the rest of LOG.1 first."""
    log = Path(log)
    inode, offset = mark
    chunks = []
    rotated = log.with_name(log.name + ".1")
    if inode is not None and rotated.exists() and rotated.stat().st_ino == inode:
        chunks.append(_read_from(rotated, offset))
        offset = 0
    if log.exists():
        chunks.append(_read_from(log, offset))
    return [json.loads(line) for chunk in chunks for line in chunk.splitlines() if line.strip()]


def _read_from(path: Path, offset: int) -> bytes:
    with path.open("rb") as f:
        f.seek(offset)
        return f.read()


def runs_of(results: Path) -> dict[str, list[dict]]:
    """A results folder's run records (runs.jsonl) by case, each case's in the order run."""
    out: dict[str, list[dict]] = {}
    for record in read_jsonl(Path(results) / "runs.jsonl"):
        out.setdefault(record["case"], []).append(record)
    return out
