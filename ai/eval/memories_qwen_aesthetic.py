"""Scores CUFED photos with a colleague's aesthetic scorer for the K1 comparison (development only).

The scorer is the release bundle qwen35-4b-aesthetic-scorer (the Qwen3.5-4B
vision tower, revision 851bf6e, with two MLP heads trained on EVA): it gives
an aesthetic and a technical score, 1-5. This module only drives it over the
albums memories_cufed compares on and writes key,aesthetic,technical, the
keys as memories_data.cufed_jobs names them. It needs the bundle's runtime
(PyTorch, transformers with qwen3_5), which the eval image does not have:
run it with the Python of D:\\A-NAS-datasets\\envs\\aesthetic.

    python -m eval.memories_qwen_aesthetic --bundle <bundle dir> --albums cufed-sample40-albums.txt \\
        --out cufed-qwen-aesthetic.csv [--threads 12]

Rows are appended as they are scored, and keys already in --out are skipped,
so a stopped run resumes.
"""

import argparse
import csv
import os
import sys
import time

from eval import memories_data


def jobs(albums, base=None):
    """[(key, image path)] of CUFED photos in the listed albums."""
    wanted = set(albums)
    return [(key, path) for key, path in memories_data.cufed_jobs(base) if key.split(":", 1)[1].split("/", 1)[0] in wanted]


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--bundle", required=True)
    parser.add_argument("--albums", required=True, help="one album name per line")
    parser.add_argument("--out", required=True)
    parser.add_argument("--threads", type=int, default=None)
    args = parser.parse_args()
    os.environ.setdefault("HF_HUB_OFFLINE", "1")
    os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
    sys.path.insert(0, os.path.abspath(args.bundle))
    import torch

    from qv_head.scorer import Scorer  # the bundle's own code

    if args.threads:
        torch.set_num_threads(args.threads)
    with open(args.albums, encoding="utf-8") as file:
        albums = [line.strip() for line in file if line.strip()]
    todo = jobs(albums)
    done = set()
    if os.path.exists(args.out):
        with open(args.out, encoding="utf-8", newline="") as file:
            done = {row["key"] for row in csv.DictReader(file)}
    scorer = Scorer(__import__("pathlib").Path(args.bundle), device="cpu")
    new = not os.path.exists(args.out)
    started, count = time.monotonic(), 0
    with open(args.out, "a", encoding="utf-8", newline="") as file:
        writer = csv.writer(file)
        if new:
            writer.writerow(["key", "aesthetic", "technical"])
        for key, path in todo:
            if key in done:
                continue
            with open(path, "rb") as image:
                result = scorer.score_bytes(image.read())
            writer.writerow([key, f"{result.aesthetic:.4f}", f"{result.technical:.4f}"])
            file.flush()
            count += 1
            if count % 50 == 0:
                print(f"{len(done) + count}/{len(todo)}, {(time.monotonic() - started) / count:.1f} s each", flush=True)
    print(f"{len(done) + count}/{len(todo)} scored into {args.out}", flush=True)


if __name__ == "__main__":
    main()
