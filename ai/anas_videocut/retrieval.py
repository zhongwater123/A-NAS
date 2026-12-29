"""Local JD search. One serial compute worker keeps a few content-keyed indexes."""
import math
import os
import re
from collections import Counter, OrderedDict
from functools import lru_cache
from pathlib import Path

# Fitted on the 127 labelled calibration queries, never selected per project.
MEAN = (0.7016488435700183, 0.4691185243721083, 0.812671134859435)
STD = (0.04708461107414872, 0.13792787858023453, 0.9302456935720301)
CUT = -0.12081946731080653
# The least best picture score a query passes with when no word is shared.
PEAK = .71


def passes(peak, dense, keyword):
    if not keyword and (peak < PEAK or dense < MEAN[1]):
        return False
    features = peak, dense, math.log1p(keyword)
    return sum((x - m) / s for x, m, s in zip(features, MEAN, STD, strict=True)) / 3 >= CUT


def fuse(*routes):
    scores, best = {}, {}
    for route in routes:
        for rank, i in enumerate(route[:20], 1):
            scores[i] = scores.get(i, 0) + 1 / (60 + rank)
            best[i] = min(rank, best.get(i, 21))
    # Caller supplies documents in catalog order. Keep the union until Go
    # has excluded used/blocked beats and applied the member's filters.
    return [{"index": i, "score": scores[i]}
            for i in sorted(scores, key=lambda i: (-scores[i], best[i], i))]


def tokens(text, cut):
    for part in re.findall(r"[\u4e00-\u9fff]+|[a-z0-9]+", text.lower()):
        yield from cut(part)


_vectors = OrderedDict()
_VECTOR_LIMIT = 20_000


def description_vectors(texts, encode):
    missing = [text for text in dict.fromkeys(texts) if (encode, text) not in _vectors]
    for i in range(0, len(missing), 12):
        batch = missing[i:i+12]
        for text, vector in zip(batch, encode(batch), strict=True):
            # A view would keep the whole batch alive.
            _vectors[encode, text] = vector.copy()
    for text in texts:
        _vectors.move_to_end((encode, text))
    rows = [_vectors[encode, text] for text in texts]
    while len(_vectors) > _VECTOR_LIMIT:
        _vectors.popitem(last=False)
    return rows


def document_fields(row):
    """What is compared of a requested document: its scene, summary and what."""
    return row["scene"], row["summary"], row["what"]


def document_text(fields):
    """The text a document's vector is of: its scene, summary and what."""
    return "。".join(fields)


class Index:
    def __init__(self, documents, encode, cut):
        self.cut = cut
        self.encode = encode
        self.words = [Counter(tokens(scene + " " + what, cut)) for scene, _, what in documents]
        self.df = Counter(term for words in self.words for term in words)
        lengths = [sum(words.values()) for words in self.words]
        avg = sum(lengths) / len(lengths) or 1
        self.norm = [1.2 * (.25 + .75 * length / avg) for length in lengths]
        texts = [document_text(fields) for fields in documents]
        # Rows are shared with the vector cache; the matrix is built per query.
        self.rows = description_vectors(texts, encode)

    def bm25(self, query):
        terms = sorted(set(tokens(query, self.cut)) - set("的了在有里上"))
        weights = {t: math.log((len(self.words) + 1) / (self.df[t] + .5)) for t in terms}
        return [sum(w * d[t] * 2.2 / (d[t] + norm) for t, w in weights.items() if t in d)
                for d, norm in zip(self.words, self.norm, strict=True)]

    def search(self, query, peak, visual):
        import numpy as np
        dense = np.stack(self.rows) @ self.encode(["为这个句子生成表示以用于检索相关文章：" + query])[0]
        keyword = self.bm25(query)
        if not passes(peak, float(max(dense)), max(keyword)):
            return []
        matches = fuse(sorted(range(len(dense)), key=lambda i: -dense[i]),
                       sorted((i for i, v in enumerate(visual) if v is not None), key=lambda i: -visual[i]),
                       sorted((i for i, v in enumerate(keyword) if v > 0), key=lambda i: -keyword[i]))
        # A route can score a candidate even if it didn't vote for it.
        # Go applies the classifier to every business-filtered candidate before the Top-6.
        for match in matches:
            i = match["index"]
            match["text"] = {"dense": float(dense[i]), "bm25": keyword[i]}
        return matches


@lru_cache(maxsize=1)
def providers():
    import jieba
    import torch
    from safetensors.torch import load_file
    from tokenizers import Tokenizer
    from torch.nn import functional as fn

    root = Path(os.environ.get("ANAS_JD_MODEL", "/usr/lib/a-nas/ai/videocut-jd.bundle"))
    if jieba.__version__ != "0.42.1" or not root.is_dir():
        raise RuntimeError("missing VideoCut search bundle")
    tokenizer = Tokenizer.from_file(str(root / "tokenizer.json"))
    tokenizer.enable_padding()
    tokenizer.enable_truncation(max_length=256)
    weights = load_file(str(root / "model.safetensors"), device="cpu")
    segmenter = jieba.Tokenizer()
    segmenter.initialize()

    # The pinned four-layer BERT encoder only needs these CPU operations.
    # Avoid loading the full Transformers stack on an interactive request.
    def linear(x, name):
        return fn.linear(x, weights[name + ".weight"], weights[name + ".bias"])

    def norm(x, name):
        return fn.layer_norm(x, (512,), weights[name + ".weight"], weights[name + ".bias"], 1e-12)

    def attention(x, mask, prefix):
        def heads(kind):
            projected = linear(x, prefix + "self." + kind)
            return projected.reshape(*x.shape[:2], 8, 64).transpose(1, 2)

        output = fn.scaled_dot_product_attention(heads("query"), heads("key"), heads("value"), mask)
        return linear(output.transpose(1, 2).reshape_as(x), prefix + "output.dense")

    @torch.inference_mode()
    def encode_batch(texts):
        batch = tokenizer.encode_batch(texts)
        ids = torch.tensor([item.ids for item in batch])
        mask = (ids != 0)[:, None, None, :]
        x = weights["embeddings.word_embeddings.weight"][ids] + weights["embeddings.token_type_embeddings.weight"][0]
        x = norm(x + weights["embeddings.position_embeddings.weight"][:ids.size(1)], "embeddings.LayerNorm")
        for layer in range(4):
            prefix = f"encoder.layer.{layer}."
            x = norm(x + attention(x, mask, prefix + "attention."), prefix + "attention.output.LayerNorm")
            hidden = fn.gelu(linear(x, prefix + "intermediate.dense"))
            x = norm(x + linear(hidden, prefix + "output.dense"), prefix + "output.LayerNorm")
        return fn.normalize(x[:, 0], dim=1).numpy()

    def encode(texts):
        threads = torch.get_num_threads()
        torch.set_num_threads(min(threads, 6))
        try:
            return encode_batch(texts)
        finally:
            torch.set_num_threads(threads)

    return encode, segmenter.cut_for_search


# Reuse BM25 and the ordered rows for unchanged projects.
@lru_cache(maxsize=4)
def index(documents, encode, cut):
    return Index(documents, encode, cut)


def by_picture(peak, rows):
    """Matches among the documents no one has described yet, which have no words to go by: under the gate's own bound
    for a query that shares no word, by their picture score. Go keeps those whose score is enough alone."""
    if peak < PEAK:
        return []
    seen = sorted((i for i, r in enumerate(rows) if r.get("undescribed") and r.get("visual") is not None),
                  key=lambda i: -rows[i]["visual"])
    return [{**match, "text": None} for match in fuse(seen)]


def picture_gate(request, _arrays):
    """Which queries pass by their pictures alone, one peak each: by_picture's bound without its documents, for a caller
    that ranks every beat itself."""
    return {"passes": [float(peak) >= PEAK for peak in request["peaks"]]}


def retrieve(request, _arrays):
    rows, peak = request["documents"], request["peak"]
    matches = by_picture(peak, rows)
    # Those described are searched among themselves: how they pass and rank is fitted, and others do not move it.
    described = [i for i, r in enumerate(rows) if not r.get("undescribed")]
    if described:
        documents = tuple(document_fields(rows[i]) for i in described)
        found = index(documents, *providers()).search(request["query"], peak, [rows[i].get("visual") for i in described])
        matches = [{**match, "index": described[match["index"]]} for match in found] + matches
        matches.sort(key=lambda match: -match["score"])  # stable: a tie stays the described one's
    return {"matches": matches}


def prepare(request, _arrays):
    """Loads the model and the dictionary ahead of a search, and the vectors of the documents it will be among."""
    encode, _ = providers()
    description_vectors([document_text(document_fields(r)) for r in request["documents"]], encode)
    return {}
