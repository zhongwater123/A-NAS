"""The vector signals the photo service computes for the memories (development only).

The memories score every photo from the image vector the library already keeps
(docs/architecture/photo-memories.md#回忆信号): the importance head (K1), the
document score (S3), the aesthetic score (S6) and the sensitive-picture
query (S7's first path). This writes what the Go side needs for that, from the
offline experiment's own definitions, so the two cannot drift apart:

- the head's weights and bias (importance_head --export);
- each group's query phrases (memories_signals.queries: the text route's
  queries without 书页, 手写笔记 and 试卷 for documents, and the fixed phrase lists);
- the hard lines: S3's document line (memories_pipeline.S3_DOC_LINE) and S7's
  vector line (memories_nsfw.VECTOR_TAIL).

    python -m eval.memories_signals_export --head <importance-head.npz> \\
        --out ../internal/photos/memories/signals.v1.json

The head was trained on CUFED, whose mirror's labels are CC BY-NC 2.0: recorded
in docs/architecture/photo-memories.md#隐私与合规, not a reason to drop it now
(the user, 2026-11-12 and 2026-12-11).
"""

import argparse
import json

import numpy as np

from eval import importance_head, memories_nsfw, memories_pipeline, memories_signals as signals

VERSION = "memories-signals/v1"


def route_model(route_path=signals.ROUTE):
    """The model the text route, and so the document queries, were calibrated for."""
    with open(route_path, encoding="utf-8") as file:
        return json.load(file)["model"]


def build(head, model):
    """The JSON object the Go package memories parses."""
    weights, bias = head
    groups = signals.queries()
    return {
        "version": VERSION,
        "model": model,
        "head": {"weights": [float(w) for w in np.asarray(weights, dtype=np.float64)], "bias": float(bias)},
        "queries": {group: list(groups[group]) for group in sorted(groups)},
        "lines": {"document": memories_pipeline.S3_DOC_LINE, "nudity": memories_nsfw.VECTOR_TAIL},
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--head", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()
    data = build(importance_head.load_head(args.head), route_model())
    with open(args.out, "w", encoding="utf-8", newline="\n") as file:
        json.dump(data, file, ensure_ascii=False, indent=1)
        file.write("\n")
    print(f"wrote {args.out}: {len(data['head']['weights'])} weights, "
          f"{sum(len(q) for q in data['queries'].values())} phrases")


if __name__ == "__main__":
    main()
