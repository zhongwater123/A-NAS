"""Scores CUFED photos with Charm (CVPR 2025) for the K1 comparison (development only).

Charm fine-tunes Dinov2-small on aesthetic and quality datasets with a
tokenizer that keeps aspect ratio and some high-resolution patches
(github.com/FBehrad/Charm, weights on Hugging Face FatemehBehrad/Charm,
Apache-2.0). Its checkpoints pickle the whole model, so they load only with
weights_only=False, which runs whatever classes the pickle names: `check`
lists those classes first with torch's own scanner and refuses any name not
on SAFE_GLOBALS, matched whole: a package prefix would also let through what
can run code (builtins.setattr beside builtins.set, numpy's runstring).

The heads compared: PARA, AADB and TAD66K (aesthetics) and SPAQ (smartphone
photo quality). Each head has its own token budget, so each tokenizes the
image itself; patch selection is "frequency", deterministic as the authors
advise for inference. Scores are each head's own scale (PARA 1-5, TAD66K
1-10, AADB and SPAQ 0-1): only the ranking within an album matters.

Runs with the Python of D:\\A-NAS-datasets\\envs\\charm (transformers 4.36,
timm 0.4.12, Charm-tokenizer 1.0.17), offline, from local weights:

    python -m eval.memories_charm_aesthetic --weights D:\\A-NAS-models\\charm --albums cufed-sample40-albums.txt \\
        --out cufed-charm.csv [--threads 12]

One head after another, each into its own file (cufed-charm-para.csv, ...), so one
model is in memory at a time; memories_cufed reads them all.
"""

import argparse
import csv
import os
import time

HEADS = {"para": "para_charm.pth", "aadb": "aadb_charm.pth", "tad66k": "tad66k_charm.pth", "spaq": "spaq_charm.pth"}
# Every name the four published checkpoints (para, aadb, tad66k, spaq) give torch's
# scanner, read 2026-12-11; the scanner leaves out what weights_only already allows.
# ml_collections' ConfigDict holds the model's settings; Charm pickles it with the model.
SAFE_GLOBALS = frozenset({
    "ml_collections.config_dict.config_dict.ConfigDict",
    "model.MlpHead", "model.Model", "model.PatchEmbeddings", "model.Transformer",
    "torch._C._nn.gelu",
    "torch.nn.modules.activation.ReLU", "torch.nn.modules.activation.Sigmoid",
    "torch.nn.modules.activation.Softmax", "torch.nn.modules.container.ModuleList",
    "torch.nn.modules.conv.Conv2d", "torch.nn.modules.dropout.Dropout", "torch.nn.modules.linear.Identity",
    "torch.nn.modules.linear.Linear", "torch.nn.modules.normalization.LayerNorm",
    "transformers.activations.GELUActivation",
    "transformers.models.dinov2.configuration_dinov2.Dinov2Config",
    *(f"transformers.models.dinov2.modeling_dinov2.Dinov2{name}"
      for name in ("Attention", "Encoder", "Layer", "LayerScale", "MLP", "SelfAttention", "SelfOutput")),
})


def check(path):
    """Names the checkpoint's pickle uses that are not on the safe list, matched whole."""
    import torch

    return [name for name in torch.serialization.get_unsafe_globals_in_checkpoint(path) if name not in SAFE_GLOBALS]


def load(weights, name):
    import torch

    path = os.path.join(weights, HEADS[name])
    unsafe = check(path)
    if unsafe:
        raise ValueError(f"{path} names classes outside the safe list: {unsafe}")
    model = torch.load(path, weights_only=False, map_location="cpu")["model_state_dict"]
    model.patch_embeddings.scales = 2
    return model.eval()


def score(model, name, tokens, pos_embed, mask):
    import torch

    with torch.inference_mode():
        prediction = model(tokens.unsqueeze(0), pos_embed.unsqueeze(0), mask.unsqueeze(0))
        if name == "para":  # a distribution over 1, 1.5, ..., 5
            values = torch.arange(1, 5.5, step=0.5, dtype=torch.float32)
            return float(torch.sum(prediction * values, dim=-1)[0])
        return float(prediction.reshape(-1)[0])


def run_head(name, weights, todo, out, tokenizer):
    """Scores the photos of todo not yet in out with one head. The model is freed on return."""
    done = set()
    new = not os.path.exists(out)
    if not new:
        with open(out, encoding="utf-8", newline="") as file:
            done = {row["key"] for row in csv.DictReader(file)}
    left = [(key, path) for key, path in todo if key not in done]
    if left:
        model, started = load(weights, name), time.monotonic()
        with open(out, "a", encoding="utf-8", newline="") as file:
            writer = csv.writer(file)
            if new:
                writer.writerow(["key", f"charm_{name}"])
            for count, (key, path) in enumerate(left, 1):
                writer.writerow([key, f"{score(model, name, *tokenizer.preprocess(path)):.4f}"])
                file.flush()
                if count % 50 == 0:
                    print(f"{name}: {len(done) + count}/{len(todo)}, {(time.monotonic() - started) / count:.1f} s each", flush=True)
    print(f"{name}: {len(todo)} photos scored in {out}", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--weights", required=True)
    parser.add_argument("--albums", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--threads", type=int, default=None)
    parser.add_argument("--check-only", action="store_true")
    parser.add_argument("--heads", default=",".join(HEADS),
                        help="the heads to run, one after another (each costs a full model pass)")
    args = parser.parse_args()
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["TRANSFORMERS_OFFLINE"] = "1"
    import torch
    from Charm_tokenizer import Backbone, ImageProcessor  # Backbone puts Charm's "model" module on sys.path

    del Backbone

    if args.check_only:
        for name, file in HEADS.items():
            print(name, check(os.path.join(args.weights, file)) or "ok")
        return
    if args.threads:
        torch.set_num_threads(args.threads)
    # The tokenizer fetches its position embeddings from Hugging Face; use the local copy.
    ImageProcessor.hf_hub_download = lambda repo_id, filename: os.path.join(args.weights, filename)
    from eval import memories_qwen_aesthetic

    with open(args.albums, encoding="utf-8") as file:
        albums = [line.strip() for line in file if line.strip()]
    todo = memories_qwen_aesthetic.jobs(albums)
    stem, extension = os.path.splitext(args.out)
    for name in filter(None, args.heads.split(",")):
        tokenizer = ImageProcessor.Charm_Tokenizer(patch_selection="frequency", training_dataset=name,
                                                   backbone="facebook/dinov2-small", without_pad_or_dropping=True)
        run_head(name, args.weights, todo, f"{stem}-{name}{extension}", tokenizer)


if __name__ == "__main__":
    main()
