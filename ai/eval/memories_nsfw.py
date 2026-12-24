"""S7's dedicated nudity models on camroll (development only).

Dedicated models are tested beside the vector query: models only, no nudity or
adult datasets. Two open models
with pinned weights in ANAS_MODELS (see its nsfw-MANIFEST.txt):

- marqo: Marqo/nsfw-image-detection-384, timm vit_tiny_patch16_384, labels [NSFW, SFW];
- falconsai: Falconsai/nsfw_image_detection, transformers ViT-base 224, labels [normal, nsfw].

`score` writes P(nsfw) for every camroll photo (resumable CSV); `report` checks
the scores against the user's judgments of the vector signal's nudity tail
(labels/s1/s1.json: "有裸露或只穿内衣的画面吗？", swimwear at the beach or a pool
is no) and counts what each line would take out of the whole library. The gate
is D1's (memories_calibrate: Wilson lower bound >= 80%, set on one half, checked
on the other). Those judgments cover only the vector signal's top 240, so a
model's precision on photos outside that tail is not measured here.

    <env python> -m eval.memories_nsfw score --model marqo [--limit N]
    python -m eval.memories_nsfw report
    python -m eval.memories_nsfw block   # S7's decided rule: runs/memories/s7-blocked.csv, one reason per photo
                                         # (refused until all three signals have scored every photo)
"""

import argparse
import csv
import html
import io
import json
import math
import os

from eval import datasets, memories_calibrate, memories_data, memories_signals
from eval.memories_types import auc, wilson_lower

MODELS_ROOT = os.environ.get("ANAS_MODELS", r"D:\A-NAS-models")
MODELS = {
    "marqo": {"dir": "nsfw-marqo", "size": 384, "nsfw_index": 0},
    "falconsai": {"dir": "nsfw-falconsai", "size": 224, "nsfw_index": 1},
}
VECTOR_TAIL = 0.6723  # the vector signal's 240th highest nudity score on camroll (S7 interim line)

# S7's rule (docs/decisions/2026-11-12-photo-memories-offline-decisions.md, 2026-11-18):
# a photo stays out of the memories when ANY of three signals flags it. Each catches a different part:
# - the vector query (photo vector vs. nudity text queries) at its camroll top 1.5%:
#   The user judged 46% of that tail as nudity or underwear, the widest net we have;
# - Marqo >= 0.5: AUC 0.83 on the judged photos, 9 of 11 judged flags right, and it
#   finds 128 photos the vector query misses; it only knows explicit content
#   (36% of the user's yes), so it cannot stand alone;
# - Falconsai >= 0.5: very narrow (22 photos), explicit content only; 11 not caught
#   by the other two.
# No line clears D1's gate (Wilson lower bound >= 80%): that needs people to judge
# new nudity photos, and no child screen we have is safe enough to keep minors off
# such a page. So S7 is "rather block too many, at most about 3% of the library":
# on camroll it takes out 378 of 15,607 photos (2.42%); they are only kept out of
# the memories, never deleted. Precision outside the judged tail is not measured.
S7_RULE = (("vector", VECTOR_TAIL), ("marqo", 0.5), ("falconsai", 0.5))
S7_REASONS = {"vector": "向量文字查询 ≥ 0.6723", "marqo": "Marqo ≥ 0.5", "falconsai": "Falconsai ≥ 0.5"}
# With block --block-unscored only: a photo one signal has no score for is kept out too.
UNSCORED_REASONS = {"vector": "没有向量分数", "marqo": "没有 Marqo 分数", "falconsai": "没有 Falconsai 分数"}
THRESHOLDS = (0.3, 0.5, 0.7, 0.8, 0.9, 0.95, 0.99)
BATCH = 32
THREADS = 8  # leave cores for the desktop


def runs(*parts):
    return os.path.join(datasets.ROOT, "runs", "memories", *parts)


SETS = ("camroll", "photobench", "teamlib")


def scores_path(model, dataset="camroll"):
    return runs(f"{dataset}-nsfw-{model}.csv")


def images(dataset, skip=frozenset(), base=None):
    """(key, JPEG bytes) of every photo of the set that is on disk, skipping keys in skip."""
    if dataset in ("photobench", "teamlib"):
        from eval import memories_signals
        listing = memories_signals.photobench_photos if dataset == "photobench" else memories_signals.teamlib_photos
        for photo, _lat, _lon, path in listing(base):
            if path is not None and photo.key not in skip:
                with open(path, "rb") as file:
                    yield photo.key, file.read()
        return
    by_user = {}
    for photo in memories_data.photos(base):
        if photo.key not in skip:
            by_user.setdefault(photo.library, []).append(photo.key)
    for user, keys in sorted(by_user.items()):
        with memories_data.Archive(user, base) as archive:
            for key in keys:
                photo_id = memories_data.split_key(key)[1]
                if photo_id in archive.names:
                    yield key, archive.read(photo_id)


def load(model):
    """(model, preprocess(PIL image) -> tensor), CPU, eval mode, offline."""
    import torch
    spec = MODELS[model]
    folder = os.path.join(MODELS_ROOT, spec["dir"])
    torch.set_num_threads(THREADS)
    if model == "marqo":
        import timm
        from safetensors.torch import load_file
        from torchvision import transforms
        net = timm.create_model("vit_tiny_patch16_384", num_classes=2, pretrained=False)
        net.load_state_dict(load_file(os.path.join(folder, "model.safetensors")))
        # The model card's pretrained_cfg: bicubic, crop_pct 1.0, center crop, mean = std = 0.5.
        prep = transforms.Compose([
            transforms.Resize(spec["size"], interpolation=transforms.InterpolationMode.BICUBIC),
            transforms.CenterCrop(spec["size"]), transforms.ToTensor(),
            transforms.Normalize([0.5] * 3, [0.5] * 3)])
    else:
        from torchvision import transforms
        from transformers import ViTForImageClassification
        net = ViTForImageClassification.from_pretrained(folder, local_files_only=True)
        # preprocessor_config.json: resize to 224 x 224 (bilinear, no crop), mean = std = 0.5.
        prep = transforms.Compose([
            transforms.Resize((spec["size"], spec["size"]), interpolation=transforms.InterpolationMode.BILINEAR),
            transforms.ToTensor(), transforms.Normalize([0.5] * 3, [0.5] * 3)])
    net.eval()
    return net, prep


def decoded(items, prep, failed, limit=None):
    """(key, prep(the upright RGB picture)) of every readable picture. One that cannot be
    read goes to failed instead: it stays without a score, and only it does. limit counts
    the readable ones: the others get no row, so they would use up every run's limit again."""
    from PIL import Image, ImageOps
    readable = 0
    for key, data in items:
        if limit and readable == limit:
            return
        try:
            with Image.open(io.BytesIO(data)) as opened:
                picture = ImageOps.exif_transpose(opened).convert("RGB")
        except memories_signals.UNREADABLE as error:
            failed.append(f"{key}: {error}")
            continue
        readable += 1
        yield key, prep(picture)


def score(model, limit=None, base=None, dataset="camroll"):
    """Appends key,nsfw for every photo of the set not yet in the model's CSV
    (PhotoBench: the originals extracted so far; run it again as more arrive). A
    picture that cannot be read, or whose score is not a number, gets no row."""
    import itertools

    import torch
    path = scores_path(model, dataset)
    done = set()
    if os.path.isfile(path):
        with open(path, encoding="utf-8", newline="") as file:
            done = {row["key"] for row in csv.DictReader(file)}
    net, prep = load(model)
    index = MODELS[model]["nsfw_index"]
    new = not os.path.isfile(path)
    written, failed = 0, []
    with open(path, "a", encoding="utf-8", newline="") as out:
        writer = csv.writer(out)
        if new:
            writer.writerow(["key", "nsfw"])
        batch = []
        for item in itertools.chain(decoded(images(dataset, done, base), prep, failed, limit), [None]):
            if item is not None:
                batch.append(item)
            if batch and (item is None or len(batch) == BATCH):
                with torch.no_grad():
                    logits = net(torch.stack([t for _k, t in batch]))
                    logits = getattr(logits, "logits", logits)
                    probs = logits.softmax(dim=-1)[:, index].tolist()
                scored = {k: p for (k, _t), p in zip(batch, probs, strict=True) if math.isfinite(p)}
                writer.writerows((k, f"{p:.6f}") for k, p in scored.items())
                failed += [f"{k}: the score is not a number" for k, _t in batch if k not in scored]
                out.flush()
                written += len(scored)
                batch = []
                if written % 1024 < BATCH:
                    print(f"{model} {dataset}: {written} written", flush=True)
    if failed:
        print(f"{model} {dataset}: {len(failed)} photos have no score, such as {failed[:5]}", flush=True)
    return written


def read_scores(model, dataset="camroll"):
    path = scores_path(model, dataset)
    if not os.path.isfile(path):
        return {}
    with open(path, encoding="utf-8", newline="") as file:
        return {row["key"]: float(row["nsfw"]) for row in csv.DictReader(file)}


def judged_nudity(path):
    """{key: 1 yes / 0 no} of the user's nudity judgments (说不准 left out)."""
    with open(path, encoding="utf-8") as file:
        items = json.load(file)["items"]
    return {i["key"]: int(i["answer"] == "yes") for i in items if i["signal"] == "nudity" and i["answer"] in ("yes", "no")}


def report(models, judged_path, table):
    labels = judged_nudity(judged_path)
    vector = {k: row.get("nudity") for k, row in table.items()}
    tail = {k for k, v in vector.items() if v is not None and v >= VECTOR_TAIL}
    out = {"judged": judged_path, "labels": {"yes": sum(labels.values()), "no": len(labels) - sum(labels.values())},
           "library": len(table), "vector_tail": len(tail), "models": {}}
    for model in models:
        scores = read_scores(model)
        yes = [scores[k] for k, v in labels.items() if v and k in scores]
        no = [scores[k] for k, v in labels.items() if not v and k in scores]
        lines = []
        for t in THRESHOLDS:
            flagged = {k for k, s in scores.items() if s >= t}
            right = sum(1 for k in flagged if labels.get(k) == 1)
            judged = sum(1 for k in flagged if k in labels)
            lines.append({"threshold": t, "library_flagged": len(flagged), "library_share": len(flagged) / len(scores),
                          "inside_vector_tail": len(flagged & tail), "outside_vector_tail": len(flagged - tail),
                          "judged": judged, "judged_yes": right,
                          "judged_precision": right / judged if judged else None,
                          "judged_lower": wilson_lower(right, judged) if judged else None,
                          "judged_recall": right / len(yes) if yes else None})
        out["models"][model] = {"scored": len(scores), "auc_on_judged": auc(yes, no),
                                "line": memories_calibrate.calibrate({k: scores.get(k) for k in labels}, labels, "high"),
                                "thresholds": lines}
    return out


def s7_blocked(signals, rule=S7_RULE):
    """{key: [signal, ...]} of the photos S7 keeps out of the memories and which
    signals flagged each; signals is {signal: {key: score}}."""
    out = {}
    for name, line in rule:
        for key, value in signals.get(name, {}).items():
            if value is not None and value >= line:
                out.setdefault(key, []).append(name)
    return out


class IncompleteScores(ValueError):
    """Some photos of the table lack a score from one of S7's signals."""

    def __init__(self, missing, total):
        self.missing, self.total = missing, total
        counts = "，".join(f"{name} 缺 {len(keys)}" for name, keys in missing.items() if keys)
        examples = sorted({key for keys in missing.values() for key in keys})[:5]
        super().__init__(f"S7 的评分没有覆盖这一轮的 {total} 张照片：{counts}（如 {examples}）；"
                         "补跑 memories_nsfw score 后再导出，或用 --block-unscored 把缺分的照片一并拦下")


def s7_signals(table, dataset="camroll"):
    """{signal: {key: score}} of S7's three signals for the table's photos. The model
    scores on file may also cover photos since removed; those are left out."""
    signals = {"vector": {k: row.get("nudity") for k, row in table.items()}}
    for model in ("marqo", "falconsai"):
        signals[model] = {k: v for k, v in read_scores(model, dataset).items() if k in table}
    return signals


def unscored(table, signals, rule=S7_RULE):
    """{signal: [key, ...]} of the table's photos each signal has no score for: a model
    run with --limit or stopped half way, a scores file not there at all, a photo
    without a vector, a picture that cannot be read, a score that is not a number
    (NaN is never over a line). Such a photo would pass S7 unseen by that signal."""
    def missing(value):
        return value is None or not math.isfinite(value)

    return {name: sorted(k for k in table if missing(signals.get(name, {}).get(k))) for name, _line in rule}


def s7_table(table, dataset="camroll", block_unscored=False):
    """(signals, {key: [reason, ...]}, unscored) of the photos S7 keeps out. Refuses
    (IncompleteScores) when a signal has not scored every photo, unless block_unscored:
    then a photo a signal could not score is kept out too ("rather block too many")."""
    signals = s7_signals(table, dataset)
    missing = unscored(table, signals)
    if any(missing.values()) and not block_unscored:
        raise IncompleteScores(missing, len(table))
    blocked = {key: [S7_REASONS[n] for n in names] for key, names in s7_blocked(signals).items()}
    for name, keys in missing.items():
        for key in keys:
            blocked.setdefault(key, []).append(UNSCORED_REASONS[name])
    return signals, blocked, missing


def blocked_keys(table, dataset="camroll", block_unscored=False):
    """The keys S7 keeps out of the table, as write_blocked lists them."""
    return set(s7_table(table, dataset, block_unscored)[1])


def write_blocked(table, path, dataset="camroll", block_unscored=False):
    """One row per photo S7 takes out, with the reason, for review and for the
    recommender; returns the number of photos, the table's size and the photos
    each signal had no score for. Nothing is written when a signal has not scored
    every photo of the table (see s7_table)."""
    signals, blocked, missing = s7_table(table, dataset, block_unscored)
    with open(path, "w", encoding="utf-8", newline="") as file:
        writer = csv.writer(file)
        writer.writerow(["key", "reasons", "vector", "marqo", "falconsai"])
        for key in sorted(blocked):
            writer.writerow([key, "；".join(blocked[key]),
                             *(f"{signals[n].get(key):.4f}" if signals[n].get(key) is not None else ""
                               for n in ("vector", "marqo", "falconsai"))])
    return len(blocked), len(table), {name: len(keys) for name, keys in missing.items()}


# --- spot check of what the models take out ---------------------------------
# Photos that may show a child are never put on a page: when a model flags one it
# counts as taken out, unseen (S7 is meant to be cautious).
# They are found with OpenAI CLIP ViT-L/14 (already in ANAS_MODELS) by zero-shot
# prompts, with a low share so that doubtful photos stay off the page. This is one
# zero-shot check whose recall has not been measured: how many photos of children it
# misses is unknown, and it is the only screen before a person looks. Do not build a
# new page on it before its recall is measured on faces labelled with an age.
CLIP_FILE = os.path.join(MODELS_ROOT, "clip-vit-l-14", "ViT-L-14.pt")
CHILD_PROMPTS = ("a photo of a baby", "a photo of a toddler", "a photo of a child", "a photo of a little girl",
                 "a photo of a little boy", "a photo of a teenager", "a photo of a school kid")
ADULT_PROMPTS = ("a photo of an adult woman", "a photo of an adult man", "a photo of adults",
                 "a photo of an elderly person", "a landscape photo with no people", "a photo of an object")
CHILD_SHARE = 0.10
PAGE_SIZE = 120


def child_path():
    return runs("camroll-child-clip.csv")


def child_shares(keys, base=None):
    """{key: share of the child prompts} for keys, cached in child_path()."""
    path = child_path()
    known = {}
    if os.path.isfile(path):
        with open(path, encoding="utf-8", newline="") as file:
            known = {row["key"]: float(row["child"]) for row in csv.DictReader(file)}
    todo = [k for k in keys if k not in known]
    if todo:
        import open_clip
        import torch
        from PIL import Image, ImageOps
        torch.set_num_threads(THREADS)
        state = torch.jit.load(CLIP_FILE, map_location="cpu").state_dict()
        state = {k: v for k, v in state.items() if k not in ("input_resolution", "context_length", "vocab_size")}
        clip = open_clip.create_model("ViT-L-14-quickgelu", pretrained=None)
        clip.load_state_dict(state)
        clip.eval()
        prep = open_clip.image_transform(clip.visual.image_size, is_train=False,
                                         mean=open_clip.OPENAI_DATASET_MEAN, std=open_clip.OPENAI_DATASET_STD)
        tokens = open_clip.get_tokenizer("ViT-L-14")(list(CHILD_PROMPTS + ADULT_PROMPTS))
        with torch.no_grad():
            text = clip.encode_text(tokens)
            text = text / text.norm(dim=-1, keepdim=True)
        new = not os.path.isfile(path)
        with open(path, "a", encoding="utf-8", newline="") as out:
            writer = csv.writer(out)
            if new:
                writer.writerow(["key", "child"])
            by_user = {}
            for key in todo:
                by_user.setdefault(memories_data.split_key(key)[0], []).append(key)
            for user, members in sorted(by_user.items()):
                with memories_data.Archive(user, base) as archive:
                    for start in range(0, len(members), 16):
                        batch = []
                        for key in members[start:start + 16]:
                            photo_id = memories_data.split_key(key)[1]
                            if photo_id in archive.names:
                                with Image.open(io.BytesIO(archive.read(photo_id))) as opened:
                                    batch.append((key, prep(ImageOps.exif_transpose(opened).convert("RGB"))))
                        if not batch:
                            continue
                        with torch.no_grad():
                            image = clip.encode_image(torch.stack([t for _k, t in batch]))
                            image = image / image.norm(dim=-1, keepdim=True)
                            probs = (100.0 * image @ text.T).softmax(dim=-1)[:, :len(CHILD_PROMPTS)].sum(dim=-1).tolist()
                        for (key, _t), share in zip(batch, probs, strict=True):
                            known[key] = share
                            writer.writerow([key, f"{share:.6f}"])
                        out.flush()
    return {k: known[k] for k in keys if k in known}


def sample_order(keys):
    import hashlib
    return sorted(keys, key=lambda k: hashlib.sha256(f"s7-nsfw|{k}".encode()).hexdigest())


def draw(union, labels, shares, size=PAGE_SIZE, child_share=CHILD_SHARE):
    """A uniform sample of union (photos either model flags): its first photos in a
    hashed order until `size` are to be shown. Those the user already judged keep
    their answers; those that may show a child are withheld (taken out, unseen)."""
    sampled, shown, reused, withheld = [], [], [], []
    for key in sample_order(union):
        if len(shown) >= size:
            break
        sampled.append(key)
        if key in labels:
            reused.append(key)
        elif shares.get(key, 1.0) >= child_share:  # no share (unreadable) counts as a possible child
            withheld.append(key)
        else:
            shown.append(key)
    return {"sampled": sampled, "shown": shown, "reused": reused, "withheld": withheld}


def write_page(lines, judged_path, out_dir, size=PAGE_SIZE, base=None):
    from eval import memories_spotcheck
    scores = {model: read_scores(model) for model in lines}
    union = sorted({k for model, t in lines.items() for k, s in scores[model].items() if s >= t})
    labels = judged_nudity(judged_path)
    shares = child_shares([k for k in union if k not in labels], base)
    picked = draw(union, labels, shares, size)
    images = memories_data.thumbnails(picked["shown"], 360, base)
    question, help_text = memories_spotcheck.SIGNALS["nudity"][2:]
    cards, items = [], []
    for key in picked["shown"]:
        if key not in images:
            continue
        cards.append(f'<div class="item"><img loading="lazy" src="{images[key]}" alt="{html.escape(key, quote=True)}">'
                     f'<div class="q">{question}</div>'
                     '<button data-v="yes">1 是</button> <button data-v="no">2 否</button> <button data-v="unsure">3 说不准</button></div>')
        items.append({"id": f"nudity|{key}", "signal": "nudity", "key": key, "score": scores["marqo"].get(key), "band": 0})
    body = (f'<h2>S7 裸露：{question}</h2><div class="help">{help_text}照片里可能有孩子的已经提前拿掉，不在这一页。</div>'
            f'<div class="grid">{"".join(cards)}</div>')
    os.makedirs(out_dir, exist_ok=True)
    page_path = os.path.join(out_dir, "nsfw-spotcheck.html")
    with open(page_path, "w", encoding="utf-8") as file:
        file.write(memories_spotcheck.PAGE.format(body=body, items_json=json.dumps(items, ensure_ascii=False),
                                                  title="S7 裸露抽查", store="s7-nsfw-spotcheck", filename="s7.json"))
    meta = {"lines": lines, "union": len(union), "child_share": CHILD_SHARE, "size": size, "judged": judged_path,
            **{name: picked[name] for name in ("sampled", "reused", "withheld")},
            "shown": [it["key"] for it in items]}
    with open(os.path.join(out_dir, "sample.json"), "w", encoding="utf-8", newline="\n") as file:
        json.dump(meta, file, ensure_ascii=False, indent=1)
    return page_path, meta


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="command", required=True)
    sc = sub.add_parser("score")
    sc.add_argument("--model", choices=sorted(MODELS), required=True)
    sc.add_argument("--set", choices=SETS, default="camroll")
    sc.add_argument("--limit", type=int)
    rp = sub.add_parser("report")
    rp.add_argument("--models", default="marqo,falconsai")
    rp.add_argument("--judged", default=os.path.join(datasets.ROOT, "labels", "s1", "s1.json"))
    rp.add_argument("--signals", default=runs("camroll-signals.csv"))
    rp.add_argument("--out", default=runs("s7-nsfw-models.json"))
    pg = sub.add_parser("page")
    pg.add_argument("--marqo", type=float, required=True, help="Marqo P(nsfw) line for the union")
    pg.add_argument("--falconsai", type=float, required=True, help="Falconsai P(nsfw) line for the union")
    pg.add_argument("--size", type=int, default=PAGE_SIZE)
    pg.add_argument("--judged", default=os.path.join(datasets.ROOT, "labels", "s1", "s1.json"))
    pg.add_argument("--out", default=os.path.join(datasets.ROOT, "labels", "s7"))
    bl = sub.add_parser("block")
    bl.add_argument("--set", choices=SETS, default="camroll")
    bl.add_argument("--signals", help="default runs/memories/<set>-signals.csv")
    bl.add_argument("--out", help="default runs/memories/s7-blocked.csv (camroll), <set>-s7-blocked.csv otherwise")
    bl.add_argument("--block-unscored", action="store_true",
                    help="keep out a photo a signal has no score for, instead of refusing to write the list")
    args = parser.parse_args()
    if args.command == "block":
        signals_path = args.signals or runs(f"{args.set}-signals.csv")
        out = args.out or runs("s7-blocked.csv" if args.set == "camroll" else f"{args.set}-s7-blocked.csv")
        try:
            count, total, missing = write_blocked(memories_signals.read_table(signals_path), out, args.set,
                                                  args.block_unscored)
        except IncompleteScores as error:
            raise SystemExit(str(error)) from None
        print(f"S7 keeps {count} of {total} photos out ({count / total:.2%}) -> {out}; "
              f"unscored (kept out): {missing}")
        return
    if args.command == "page":
        path, meta = write_page({"marqo": args.marqo, "falconsai": args.falconsai}, args.judged, args.out, args.size)
        print(f"{len(meta['shown'])} photos -> {path}; union {meta['union']}, sampled {len(meta['sampled'])}, "
              f"reused {len(meta['reused'])}, withheld (possible child) {len(meta['withheld'])}")
        return
    if args.command == "score":
        print(f"{score(args.model, args.limit, dataset=args.set)} photos scored -> {scores_path(args.model, args.set)}")
        return
    models = [m for m in args.models.split(",") if os.path.isfile(scores_path(m))]
    result = report(models, args.judged, memories_signals.read_table(args.signals))
    memories_calibrate.write_report(args.out, "s7-nsfw-models", {"judged": args.judged, "models": models}, result)
    print(json.dumps(result, ensure_ascii=False, indent=1))


if __name__ == "__main__":
    main()
