"""External aesthetic scores for the album-memories experiment (development only).

Stage 3 found that the "aesthetic" signal (cosine of an EmbeddingGemma image
vector to text prompts) carries the most weight on CUFED. Published work says
true aesthetic models barely beat random at picking important event photos
(CUFED paper, CVPR 2016), so this scores the same images with two downloaded
aesthetic models and stage 3 compares them:

- TOPIQ-IAA, ResNet50 (pyiqa "topiq_iaa_res50", cfanet_iaa_ava_res50-3cd62bb3.pth);
- LAION improved aesthetic predictor (sac+logos+ava1-l14-linearMSE.pth, an MLP
  on L2-normalised OpenAI CLIP ViT-L/14 image features).

It needs PyTorch, pyiqa and open_clip, which the AI Worker does not ship: run
it with the separate environment D:\\A-NAS-datasets\\envs\\aesthetic.

    <env>\\Scripts\\python.exe -m eval.memories_aesthetic --set cufed --models-dir D:\\A-NAS-models --out <csv>

Output CSV: key,topiq,laion (blank where an image could not be read). The models
run one after another, each over every photo into its own file beside the output
(<out>-topiq.csv, <out>-laion.csv), so one is in memory at a time; the output is
written when all are done. It resumes: keys already in the output, or in a model's
own file, are skipped.
"""

import argparse
import csv
import os
import sys
import time

from eval import datasets

TOPIQ = os.path.join("topiq-iaa", "cfanet_iaa_ava_res50-3cd62bb3.pth")
LAION = os.path.join("laion-aesthetic", "sac+logos+ava1-l14-linearMSE.pth")
CLIP = os.path.join("clip-vit-l-14", "ViT-L-14.pt")


def jobs(name, base=None):
    """(key, image path) of a data set."""
    # Imported here: memories_charm_aesthetic and its test use this module's runner without NumPy.
    from eval import memories_data

    if name == "cufed":
        return memories_data.cufed_jobs(base)
    found = []
    for user in memories_data.users(base):
        archive = memories_data.Archive(user, base)
        if archive.zip is not None:
            raise SystemExit("unpack camroll's images.zip first")
        for photo_id, path in sorted(archive.names.items()):
            found.append((memories_data.key_of(user, photo_id), path))
    return found


def laion_head(torch):
    """The predictor's MLP, layer for layer as in its simple_inference.py."""
    nn = torch.nn
    return nn.Sequential(nn.Linear(768, 1024), nn.Dropout(0.2), nn.Linear(1024, 128), nn.Dropout(0.2),
                         nn.Linear(128, 64), nn.Dropout(0.1), nn.Linear(64, 16), nn.Linear(16, 1))


def load_topiq(models_dir):
    import pyiqa

    return pyiqa.create_metric("topiq_iaa_res50", device="cpu", pretrained_model_path=os.path.join(models_dir, TOPIQ))


def load_laion(models_dir):
    import open_clip
    import torch

    # open_clip 4 no longer reads OpenAI's TorchScript file: take its state dict
    # and load it into the matching architecture (OpenAI's models use QuickGELU).
    state = torch.jit.load(os.path.join(models_dir, CLIP), map_location="cpu").state_dict()
    state = {k: v for k, v in state.items() if k not in ("input_resolution", "context_length", "vocab_size")}
    clip = open_clip.create_model("ViT-L-14-quickgelu", pretrained=None)
    clip.load_state_dict(state)
    clip.eval()
    preprocess = open_clip.image_transform(clip.visual.image_size, is_train=False,
                                           mean=open_clip.OPENAI_DATASET_MEAN, std=open_clip.OPENAI_DATASET_STD)
    head = laion_head(torch)
    state = torch.load(os.path.join(models_dir, LAION), map_location="cpu")
    head.load_state_dict({k.removeprefix("layers."): v for k, v in state.items()})
    head.eval()
    return clip, preprocess, head


BATCH = 16  # CLIP runs about 2.4x faster per image in batches of this size on CPU


def read_images(paths):
    """RGB images, None where one cannot be read."""
    from PIL import Image

    images = []
    for path in paths:
        try:
            with Image.open(path) as image:
                images.append(image.convert("RGB"))
        except (OSError, ValueError) as error:
            print(f"{path}: {error}", file=sys.stderr)
            images.append(None)
    return images


def topiq_scores(topiq, paths):
    """One image at a time: their sizes differ."""
    import torch
    from torchvision.transforms.functional import to_tensor

    with torch.no_grad():
        return [None if im is None else float(topiq(to_tensor(im).unsqueeze(0)).item())  # RGB in 0-1
                for im in read_images(paths)]


def laion_scores(models, paths):
    """CLIP and the head on it, in one batch."""
    import torch

    clip, preprocess, head = models
    images = read_images(paths)
    present = [im for im in images if im is not None]
    if not present:
        return [None] * len(paths)
    with torch.no_grad():
        features = clip.encode_image(torch.stack([preprocess(im) for im in present]))
        features = features / features.norm(dim=-1, keepdim=True)
        scores = iter(head(features.float()).squeeze(1).tolist())
    return [None if im is None else next(scores) for im in images]


def started(path):
    """Whether a scores CSV has its header: a run stopped as it opened the file leaves it empty."""
    return os.path.exists(path) and os.path.getsize(path) > 0


def cut_half_row(path):
    """Takes off a last row without its line end: a run stopped while writing leaves part of one,
    and the next row would go on in the same line. Its photo is scored again."""
    if not started(path):
        return
    with open(path, "rb+") as file:
        data = file.read()
        whole = data.rfind(b"\n") + 1
        if whole < len(data):
            print(f"{path}: dropped half a row at its end", file=sys.stderr)
            file.truncate(whole)


def read_rows(path):
    """{key: row} of a scores CSV; empty when there is none yet."""
    if not started(path):
        return {}
    with open(path, encoding="utf-8", newline="") as file:
        return {row["key"]: row for row in csv.DictReader(file)}


def run_model(column, load, score, todo, out, batch=1, digits=5):
    """Scores the photos of todo not yet in out with one model: load() makes it,
    score(model, paths) gives one value a path, None where there is none. The model is
    freed on return, so models run through here are never in memory together."""
    cut_half_row(out)
    new, done = not started(out), read_rows(out)
    left = [(key, path) for key, path in todo if key not in done]
    if left:
        model, began = load(), time.monotonic()
        with open(out, "a", encoding="utf-8", newline="") as file:
            writer = csv.writer(file)
            if new:
                writer.writerow(["key", column])
            for start in range(0, len(left), batch):
                chunk = left[start:start + batch]
                for (key, _path), value in zip(chunk, score(model, [path for _key, path in chunk]), strict=True):
                    writer.writerow([key, "" if value is None else f"{value:.{digits}f}"])
                file.flush()
                count = start + len(chunk)
                if (start // batch) % 50 == 49:
                    print(f"{column}: {count}/{len(left)}, {(time.monotonic() - began) / count:.1f} s each", flush=True)
    print(f"{column}: {len(todo)} photos scored in {out}", flush=True)


def run_models(models, todo, out):
    """models: [(column, load, score, batch)], one after another over the photos of todo not
    yet in out, each into its own file beside it; then their rows are added to out."""
    header = ["key", *[column for column, *_rest in models]]
    cut_half_row(out)
    done = read_rows(out)
    if done and list(next(iter(done.values()))) != header:
        raise SystemExit(f"{out} has other columns than {header}: give another --out")
    todo = [(key, path) for key, path in todo if key not in done]
    if not todo:
        return
    stem, extension = os.path.splitext(out)
    values = {}
    for column, load, score, batch in models:
        part = f"{stem}-{column}{extension}"
        run_model(column, load, score, todo, part, batch)
        values[column] = read_rows(part)
    new = not started(out)
    with open(out, "a", encoding="utf-8", newline="") as file:
        writer = csv.writer(file)
        if new:
            writer.writerow(header)
        writer.writerows([key, *[values[column][key][column] for column in header[1:]]] for key, _path in todo)


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--set", choices=("cufed", "camroll"), required=True)
    parser.add_argument("--models-dir", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--limit", type=int, default=0, help="score only the first N images (a smoke test)")
    args = parser.parse_args()
    todo = jobs(args.set, datasets.ROOT)
    if args.limit:
        todo = todo[:args.limit]
    import torch

    torch.set_num_threads(max(1, (os.cpu_count() or 2) - 1))
    run_models([("topiq", lambda: load_topiq(args.models_dir), topiq_scores, 1),
                ("laion", lambda: load_laion(args.models_dir), laion_scores, BATCH)], todo, args.out)


if __name__ == "__main__":
    main()
