"""Exports S7's two nudity classifiers to ONNX for the AI Worker (development only).

The Worker runs ONNX Runtime, not timm, so the two models the offline
experiment chose (eval.memories_nsfw: Marqo's timm ViT-tiny at 384 px and
Falconsai's transformers ViT-base at 224 px) are exported once here, in the
environment that scored them, and checked: on CHECK_IMAGES pictures the ONNX
model's P(nsfw), with the Worker's own preprocessing (anas_ai.signals), must
match the PyTorch model's with the experiment's torchvision preprocessing
within TOLERANCE. It prints what each manifest under deploy/models pins.

    <env python> -m eval.memories_nsfw_export --out <dir> [--images <folder of JPEGs>]

No nudity dataset is used: the check pictures are synthetic or the given folder's.
"""

import argparse
import hashlib
import io
import json
import os

import numpy as np
from PIL import Image

from anas_ai import signals
from eval import memories_nsfw

OPSET = 17
TOLERANCE = 1e-4
CHECK_IMAGES = 12
SPECS = {
    "marqo": {"file": "nsfw-marqo-384.onnx", "resample": "bicubic", "crop": True},
    "falconsai": {"file": "nsfw-falconsai-224.onnx", "resample": "bilinear", "crop": False},
}


def check_images(folder=None, count=CHECK_IMAGES, seed=11):
    """JPEG bytes: the folder's first count pictures, else synthetic ones of mixed shapes."""
    if folder:
        names = sorted(n for n in os.listdir(folder) if n.lower().endswith((".jpg", ".jpeg")))[:count]
        found = []
        for name in names:
            with open(os.path.join(folder, name), "rb") as file:
                found.append(file.read())
        return found
    rng = np.random.default_rng(seed)
    out = []
    for i in range(count):
        width, height = [(640, 480), (480, 640), (1600, 900), (300, 300)][i % 4]
        base = rng.integers(0, 256, size=(8, 8, 3), dtype=np.uint8)
        image = Image.fromarray(base).resize((width, height), Image.Resampling.BICUBIC)
        buffer = io.BytesIO()
        image.save(buffer, "JPEG", quality=92)
        out.append(buffer.getvalue())
    return out


def export(model, path):
    import torch

    net, prep = memories_nsfw.load(model)
    size = memories_nsfw.MODELS[model]["size"]

    class Logits(torch.nn.Module):
        def __init__(self, inner):
            super().__init__()
            self.inner = inner

        def forward(self, pixels):
            out = self.inner(pixels)
            return out.logits if hasattr(out, "logits") else out

    torch.onnx.export(Logits(net).eval(), torch.zeros(1, 3, size, size), path, input_names=["pixels"],
                      output_names=["logits"], opset_version=OPSET, dynamo=False)
    return net, prep


def torch_scores(model, net, prep, images):
    """P(nsfw) of each picture with the experiment's model and preprocessing."""
    import torch
    from PIL import ImageOps

    index = memories_nsfw.MODELS[model]["nsfw_index"]
    found = []
    with torch.no_grad():
        for data in images:
            with Image.open(io.BytesIO(data)) as opened:
                batch = prep(ImageOps.exif_transpose(opened).convert("RGB"))[None]
            out = net(batch)
            found.append(float(torch.softmax(getattr(out, "logits", out), -1)[0, index]))
    return found


def manifest_fields(model, path):
    spec, info = SPECS[model], memories_nsfw.MODELS[model]
    with open(path, "rb") as file:
        digest = hashlib.sha256(file.read()).hexdigest()
    return {"file": os.path.basename(path), "sizeBytes": os.path.getsize(path), "sha256": digest,
            "nsfw": {"size": info["size"], "index": info["nsfw_index"], "resample": spec["resample"],
                     "crop": spec["crop"]}}


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--out", required=True)
    parser.add_argument("--images")
    args = parser.parse_args()
    import onnxruntime

    os.makedirs(args.out, exist_ok=True)
    images = check_images(args.images)
    for model, spec in SPECS.items():
        path = os.path.join(args.out, spec["file"])
        net, prep = export(model, path)
        fields = manifest_fields(model, path)
        session = onnxruntime.InferenceSession(path, providers=["CPUExecutionProvider"])
        info = memories_nsfw.MODELS[model]
        worst = 0.0
        for data, expected in zip(images, torch_scores(model, net, prep, images), strict=True):
            with Image.open(io.BytesIO(data)) as opened:
                image = signals.classifier_input(opened.convert("RGB"), info["size"], spec["resample"], spec["crop"])
            pixels = ((np.asarray(image, dtype=np.float32) / 255 - 0.5) / 0.5).transpose(2, 0, 1)[None]
            logits = session.run(None, {"pixels": pixels})[0][0]
            exp = np.exp(logits - logits.max())
            worst = max(worst, abs(float(exp[info["nsfw_index"]] / exp.sum()) - expected))
        print(json.dumps({"model": model, "maxDifference": worst, **fields}))
        if worst > TOLERANCE:
            raise SystemExit(f"{model}: ONNX and PyTorch differ by {worst} > {TOLERANCE}")


if __name__ == "__main__":
    main()
