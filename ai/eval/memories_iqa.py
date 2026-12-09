"""More image-quality and aesthetic models from pyiqa, on a sample of CUFED (development only).

The user asked to put more candidates into the K1 aesthetic comparison
(2026-11-13). These run through pyiqa with weights already in its cache
(see D:\\A-NAS-models\\aesthetic-MANIFEST.txt):

- nima-vgg16-ava      NIMA, VGG16, trained on AVA (aesthetic)
- musiq-ava           MUSIQ, multi-scale, trained on AVA (aesthetic)
- clipiqa+_vitL14_512 CLIP-IQA+ on CLIP ViT-L/14 (quality from text prompts)
- liqe_mix            LIQE on CLIP ViT-B/32 (technical quality)

Only the albums listed in --albums-file are scored (the 40-album sample all
candidates share). Run with the separate environment D:\\A-NAS-datasets\\envs\\aesthetic:

    <env>\\Scripts\\python.exe -m eval.memories_iqa --albums-file <txt> --out <csv>

Output CSV: key plus one column per metric; it resumes like memories_aesthetic.
"""

import argparse
import csv
import os
import sys

from eval import datasets, memories_data

MIN_SIDE = 224
METRICS = ("nima-vgg16-ava", "musiq-ava", "clipiqa+_vitL14_512", "liqe_mix")


def column(metric):
    return metric.replace("-", "_").replace("+", "plus").lower()


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--albums-file", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--metrics", default=",".join(METRICS))
    parser.add_argument("--threads", type=int, default=max(1, (os.cpu_count() or 2) - 1))
    args = parser.parse_args()
    import pyiqa
    import timm
    import torch
    from PIL import Image
    from torchvision.transforms.functional import to_tensor

    # NIMA builds its backbone with timm pretrained=True, which would fetch ImageNet
    # weights (553 MB for VGG16) only to overwrite every one of them with NIMA's own
    # checkpoint (loaded with strict=True). Build the backbone empty instead.
    create = timm.create_model
    timm.create_model = lambda *a, **k: create(*a, **(k | {"pretrained": False}))
    torch.set_num_threads(args.threads)
    with open(args.albums_file, encoding="utf-8") as file:
        albums = {line.strip() for line in file if line.strip()}
    todo = [(k, p) for k, p in memories_data.cufed_jobs(datasets.ROOT) if k.split(":")[1].split("/")[0] in albums]
    metrics = args.metrics.split(",")
    done = set()
    if os.path.exists(args.out):
        with open(args.out, encoding="utf-8") as file:
            done = {row["key"] for row in csv.DictReader(file)}
    models = {m: pyiqa.create_metric(m, device="cpu") for m in metrics}
    new = not os.path.exists(args.out)
    with open(args.out, "a", encoding="utf-8", newline="") as file:
        writer = csv.writer(file)
        if new:
            writer.writerow(["key", *[column(m) for m in metrics]])
        for n, (key, path) in enumerate(todo, 1):
            if key in done:
                continue
            try:
                with Image.open(path) as image:
                    rgb = image.convert("RGB")
                if min(rgb.size) < MIN_SIDE:  # LIQE refuses images under 224 px; a few CUFED photos are
                    scale = MIN_SIDE / min(rgb.size)
                    rgb = rgb.resize((round(rgb.width * scale), round(rgb.height * scale)), Image.BICUBIC)
                x = to_tensor(rgb).unsqueeze(0)
                with torch.no_grad():
                    values = [f"{float(models[m](x).item()):.5f}" for m in metrics]
            except (OSError, ValueError, RuntimeError, AssertionError) as error:
                print(f"{key}: {error}", file=sys.stderr)
                values = [""] * len(metrics)
            writer.writerow([key, *values])
            file.flush()
            if n % 100 == 0:
                print(f"{n}/{len(todo)}", flush=True)


if __name__ == "__main__":
    main()
