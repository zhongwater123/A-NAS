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

Output CSV: key,topiq,laion (blank where an image could not be read). It
resumes: keys already in the output are skipped.
"""

import argparse
import csv
import os
import sys

from eval import datasets, memories_data

TOPIQ = os.path.join("topiq-iaa", "cfanet_iaa_ava_res50-3cd62bb3.pth")
LAION = os.path.join("laion-aesthetic", "sac+logos+ava1-l14-linearMSE.pth")
CLIP = os.path.join("clip-vit-l-14", "ViT-L-14.pt")


def jobs(name, base=None):
    """(key, image path) of a data set."""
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


def load_models(models_dir):
    import open_clip
    import pyiqa
    import torch

    torch.set_num_threads(max(1, (os.cpu_count() or 2) - 1))
    topiq = pyiqa.create_metric("topiq_iaa_res50", device="cpu",
                                pretrained_model_path=os.path.join(models_dir, TOPIQ))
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
    return torch, topiq, clip, preprocess, head


BATCH = 16  # CLIP runs about 2.4x faster per image in batches of this size on CPU


def score_batch(paths, models):
    """[(topiq, laion)] for image paths; (None, None) where an image cannot be read.
    TOPIQ goes one image at a time (sizes differ), CLIP in one batch."""
    from PIL import Image
    from torchvision.transforms.functional import to_tensor

    torch, topiq, clip, preprocess, head = models
    images = []
    for path in paths:
        try:
            with Image.open(path) as image:
                images.append(image.convert("RGB"))
        except (OSError, ValueError) as error:
            print(f"{path}: {error}", file=sys.stderr)
            images.append(None)
    present = [im for im in images if im is not None]
    if not present:
        return [(None, None)] * len(paths)
    with torch.no_grad():
        topiq_scores = [float(topiq(to_tensor(im).unsqueeze(0)).item()) for im in present]  # RGB in 0-1
        features = clip.encode_image(torch.stack([preprocess(im) for im in present]))
        features = features / features.norm(dim=-1, keepdim=True)
        laion_scores = head(features.float()).squeeze(1).tolist()
    scores = iter(zip(topiq_scores, laion_scores, strict=True))
    return [(None, None) if im is None else next(scores) for im in images]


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
    done = set()
    if os.path.exists(args.out):
        with open(args.out, encoding="utf-8") as file:
            done = {row["key"] for row in csv.DictReader(file)}
    models = load_models(args.models_dir)
    new = not os.path.exists(args.out)
    with open(args.out, "a", encoding="utf-8", newline="") as file:
        writer = csv.writer(file)
        if new:
            writer.writerow(["key", "topiq", "laion"])
        todo = [(key, path) for key, path in todo if key not in done]
        for start in range(0, len(todo), BATCH):
            chunk = todo[start:start + BATCH]
            for (key, _path), (topiq, laion) in zip(chunk, score_batch([p for _k, p in chunk], models), strict=True):
                writer.writerow([key, "" if topiq is None else f"{topiq:.5f}", "" if laion is None else f"{laion:.5f}"])
            file.flush()
            if (start // BATCH) % 10 == 0:
                print(f"{start + len(chunk)}/{len(todo)}", flush=True)

if __name__ == "__main__":
    main()
