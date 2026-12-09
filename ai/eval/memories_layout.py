"""V1's composition check: a perceptual hash per photo (development only).

Owners mark two photos 照片重复 when they share the composition, and the image
vector V1's 0.95 line reads (EmbeddingGemma) is about content, not layout: in
the team library's round-1 review, two of the seven stories flagged for
duplicates (one of them flagged again on 2026-12-08) kept their pair at cosine
0.945-0.949. A pHash compares layout directly. On 2026-12-08 (A,
runs/memories/dedupe-compare.json) it was set on S2's judged camroll pairs
(precision 0.90) and then caught all seven flagged stories while touching one
more unflagged story than the cosine line alone; DINOv2 (patch grid), SSCD and
LPIPS did no better than layout features that need no model.

pHash: grey, 32 x 32 (box filter), the 2-D DCT's top-left 8 x 8 without the DC
term (63 values), each bit set when the value is above their median. Two
photos are near copies when at most PHASH_BITS of the 63 bits differ.

    python -m eval.memories_layout --signals <set-signals.csv> --out runs/memories/<set>-phash.json
"""

import argparse
import io
import json
import os

import numpy as np
from PIL import Image, ImageOps

from eval import datasets, memories_signals as signals

BITS = 63
PHASH_BITS = 16  # at most this many differing bits: a near copy (similarity 0.746 on S2's line)


def dct_matrix(n=32):
    k, x = np.arange(n)[:, None], np.arange(n)[None, :]
    m = np.cos(np.pi * (2 * x + 1) * k / (2 * n)) * np.sqrt(2 / n)
    m[0] /= np.sqrt(2)
    return m


_DCT = dct_matrix()


def phash(image):
    """63-bit perceptual hash of a PIL image (any mode, EXIF orientation already applied)."""
    grey = np.asarray(image.convert("L").resize((32, 32), Image.Resampling.BOX), dtype=np.float64)
    low = (_DCT @ grey @ _DCT.T)[:8, :8].flatten()[1:]
    bits = low > np.median(low)
    return int("".join("1" if b else "0" for b in bits), 2)


def distance(a, b):
    return bin(a ^ b).count("1")


def read_image(files, key):
    with Image.open(io.BytesIO(files.read(key))) as opened:
        opened.draft("RGB", (512, 512))  # JPEG: decode at a reduced size, enough for 32 x 32
        return ImageOps.exif_transpose(opened).convert("RGB")


def main():
    from eval.memories_review import PhotoFiles
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--signals", required=True, help="the set's signal table (its keys are hashed)")
    parser.add_argument("--out", required=True)
    args = parser.parse_args()
    table = signals.read_table(args.signals)
    found, missing = {}, 0
    if os.path.exists(args.out):
        with open(args.out, encoding="utf-8") as file:
            found = json.load(file)
    files = PhotoFiles(datasets.ROOT)
    for n, key in enumerate(sorted(table)):
        if key in found:
            continue
        try:
            found[key] = f"{phash(read_image(files, key)):016x}"
        except (FileNotFoundError, KeyError):
            missing += 1
        if n % 1000 == 0:
            print(n, flush=True)
    files.close()
    with open(args.out, "w", encoding="utf-8") as file:
        json.dump(found, file)
    print(f"{len(found)} hashed, {missing} without an image -> {args.out}")


if __name__ == "__main__":
    main()
