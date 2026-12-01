"""The managed Hermes policy with additions merged in key by key: a block the policy already has
keeps its other keys. scenarios.py (a case's policy) and policy.sh (the test scripts) both use it.

The result is written as JSON, which is YAML too: dumped as YAML, a string like "off" comes out
bare, and Hermes, reading YAML 1.1, takes it for false.

  python -m vnas_eval.policy CONFIG YAML    merge YAML into the policy file CONFIG
"""
from __future__ import annotations

import json
import sys
from pathlib import Path


def merge(base: dict, extra: dict) -> dict:
    for key, value in extra.items():
        base[key] = merge(base.get(key) or {}, value) if isinstance(value, dict) else value
    return base


def merged(policy: str, extra: dict) -> str:
    """The policy text with extra merged in, as the JSON to write in its place."""
    from ruamel.yaml import YAML
    return json.dumps(merge(YAML(typ="safe", pure=True).load(policy) or {}, extra), ensure_ascii=False, indent=1) + "\n"


if __name__ == "__main__":
    from ruamel.yaml import YAML
    config = Path(sys.argv[1])
    config.write_text(merged(config.read_text(encoding="utf-8"), YAML(typ="safe", pure=True).load(sys.argv[2]) or {}),
                      encoding="utf-8")
