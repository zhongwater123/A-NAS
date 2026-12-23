"""How much the memories' daily pass costs on each way of getting at the image vectors (development only).

ADR 0028 keeps the vectors in the photo Catalog and makes Qdrant a rebuildable
index that answers "the N closest to this". The memories design (D2, D3) does
not ask that question every day: the per-photo results that need a vector
(the importance head, the document and nudity text-query scores, burst stacks)
are worked out once when a photo is indexed and kept as numbers; the daily
pass reads those numbers for the whole library and reads vectors only for the
day's few hundred candidates (MMR and preference). This measures what that
choice saves, against the two other ways the daily pass could get the same
numbers:

- A (the design): the daily pass reads the stored scores and stacks, and the
  candidates' vectors from the Catalog. The per-photo work at indexing time
  is timed apart, per photo.
- B (ask Qdrant every day): no stored scores. Qdrant is started cold (it stops
  when idle, ADR 0028), then scores the whole library with the head's weight
  vector and every text query (limit = library size), finds each photo's
  burst neighbours (a filtered query per photo: same library, the 30 seconds
  before it, cosine >= 0.97), and returns the candidates' vectors.
- C (load every vector every day): the daily pass reads every vector from the
  Catalog, computes everything in memory and lets it go.

All three must give the same numbers; the run checks that, with Qdrant's
scores allowed to differ from numpy's by float rounding.

Each path runs in a process of its own, so the peak resident memory is that
path's alone; Qdrant's CPU time and peak memory are read from /proc. The
Catalog is SQLite with the product's embeddings table (float32 little-endian
blobs). Qdrant is the pinned 1.20.0 binary with the product's config
(deploy/qdrant/config.yaml: no HNSW graph for the photo collection, one
optimiser thread), reached over REST from Python: the product's Go service
uses gRPC, whose messages are smaller and cheaper to decode, so B's
transfer cost here is an upper bound on the product's.

Libraries: camroll's 20 libraries as one (15,607 photos), then 3 and 7 copies
of it moved 12 years apart each (about 47,000 and 109,000 photos). Before B is
measured the index's segments are merged, as a long-lived product index's are
(wait_settled); unmerged, the upload's dozens of segments made B more than
half again slower. --paths B --reuse re-measures one path over the Catalogs and
indexes of an earlier run.

    docker run --rm --user $(id -u):$(id -g) -e HOME=/tmp --cpuset-cpus 0-7 \\
      -v $PWD:/src -w /src/ai -v /mnt/d/A-NAS-datasets:/datasets -v ~/mvp:/mvp -v <qdrant dir>:/qe/bin:ro \\
      -e ANAS_QDRANT_BINARY=/qe/bin/qdrant -e ANAS_QDRANT_STORAGE=/mvp/qdrant \\
      anas-ai-dev:trixie python3 -m eval.memories_vector_paths --work /mvp \\
        --model-dir /datasets/cache/<model> --signals /datasets/runs/memories/camroll-signals.csv \\
        --head /datasets/nas-bench/memories/data/importance-head.npz --out /datasets/runs/memories/vector-paths.json
"""

import argparse
import bisect
import csv
import hashlib
import json
import os
import platform
import sqlite3
import statistics
import subprocess
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime

import numpy as np

from eval import memories_data, memories_signals as signals, qdrant_common as qc

COPIES = {"all": 1, "all3": 3, "all7": 7}
SHIFT_YEARS = 12  # copies move this many years apart: no two copies share a day, 29 February stays valid
WINDOW_S = int(signals.STACK_WINDOW.total_seconds())  # 30
STACK_COSINE = signals.STACK_COSINE  # 0.97
CANDIDATES = 300  # photos a day's recall hands to selection (V1) and preference (L3)
COLLECTION = "images"
BATCH = 256  # points per upsert, as in the product's sync
NEIGHBOUR_BATCH = 500  # burst queries per batch request
INGEST_SAMPLE = 1000  # photos timed one by one for path A's indexing-time work
TOL = 1e-4  # Qdrant sums in another order than numpy (float32 SIMD); tolerance on any score


# --- the library ----------------------------------------------------------------------------------------------

def epoch(text):
    return int(datetime.fromisoformat(text).timestamp())


def base_photos(model_dir, signals_csv):
    """(keys, libraries, taken_at seconds, vectors) of camroll's photos with a vector, a library and a time."""
    vectors = memories_data.cached_vectors(model_dir, "camroll")
    keys, libraries, taken, rows = [], [], [], []
    with open(signals_csv, encoding="utf-8", newline="") as file:
        for row in csv.DictReader(file):
            vector = vectors.get(row["key"])
            if vector is None or not row["taken_at"]:
                continue
            keys.append(row["key"])
            libraries.append(row["library"])
            taken.append(epoch(row["taken_at"]))
            rows.append(np.asarray(vector, dtype=np.float32))
    return keys, libraries, np.asarray(taken, dtype=np.int64), np.stack(rows)


def library(base, copies):
    """`copies` copies of the base library, each SHIFT_YEARS later than the last, under new keys."""
    keys, libraries, taken, vectors = base
    year = 365.2425 * 86400
    out_keys, out_libs, out_taken = [], [], []
    for copy in range(copies):
        out_keys += [f"{key}#{copy}" for key in keys]
        out_libs += libraries
        out_taken.append(taken + round(copy * SHIFT_YEARS * year))
    return out_keys, out_libs, np.concatenate(out_taken), np.tile(vectors, (copies, 1))


def queries(model_dir):
    """The text-query matrices the signals score against, by group (document and nudity are the ones in use)."""
    cache = memories_data.load_npz(os.path.join(model_dir, memories_data.QUERY_CACHE_NAME))
    return {group: signals.query_matrix(group, cache).astype(np.float32) for group in ("document", "nudity")}


def candidates(keys):
    """A fixed sample of CANDIDATES keys: the day's candidates, the same on every path."""
    return sorted(keys, key=lambda key: hashlib.sha256(key.encode()).hexdigest())[:CANDIDATES]


# --- the numbers every path must produce -------------------------------------------------------------------------

def scores_numpy(vectors, head, matrices):
    """importance, document and nudity for every row of `vectors` (float32 in, float64 out)."""
    w, b = head
    importance = vectors.astype(np.float64) @ w + b
    document = (vectors @ matrices["document"].T).max(axis=1).astype(np.float64)
    nudity = (vectors @ matrices["nudity"].T).max(axis=1).astype(np.float64)
    return importance, document, nudity


def window_counts(assets):
    """Per (key, library, taken_at) row: how many rows of its library were taken in
    [taken_at - WINDOW_S, taken_at], itself included; path B's query limit."""
    times = {}
    for _key, lib, t in assets:
        times.setdefault(lib, []).append(t)
    for values in times.values():
        values.sort()
    return [bisect.bisect_right(times[lib], t) - bisect.bisect_left(times[lib], t - WINDOW_S) for _key, lib, t in assets]


def burst_pairs(libraries, taken, vectors):
    """Pairs (earlier, later) of row indices: same library, at most WINDOW_S apart, cosine >= STACK_COSINE.
    The stacks are their connected components; the pairs are compared, being what both B and C find."""
    order = np.lexsort((np.arange(len(taken)), taken))
    pairs = set()
    by_library = {}
    for row in order:
        by_library.setdefault(libraries[row], []).append(row)
    for rows in by_library.values():
        times = taken[rows]
        start = 0
        for i, row in enumerate(rows):
            while times[i] - times[start] > WINDOW_S:
                start += 1
            if start < i:
                earlier = rows[start:i]
                cos = vectors[earlier] @ vectors[row]
                for other, value in zip(earlier, cos, strict=True):
                    if value >= STACK_COSINE:
                        pairs.add((int(other), int(row)))
    return pairs


# --- the Catalog ---------------------------------------------------------------------------------------------------

def build_catalog(path, keys, libraries, taken, vectors, head, matrices):
    """SQLite with the product's embeddings table, the assets' library and time, and path A's stored numbers."""
    if os.path.exists(path):
        os.remove(path)
    db = sqlite3.connect(path)
    db.executescript("""
        PRAGMA journal_mode = WAL;
        CREATE TABLE assets (object_id TEXT PRIMARY KEY, library TEXT NOT NULL, taken_at INTEGER NOT NULL);
        CREATE INDEX assets_by_time ON assets (library, taken_at);
        CREATE TABLE embeddings (object_id TEXT NOT NULL, derivation TEXT NOT NULL, model TEXT NOT NULL,
                                 vector BLOB NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (object_id, derivation));
        CREATE TABLE memories_scores (object_id TEXT PRIMARY KEY, importance REAL, document REAL, nudity REAL);
        CREATE TABLE memories_bursts (earlier TEXT NOT NULL, later TEXT NOT NULL, PRIMARY KEY (earlier, later));
    """)
    importance, document, nudity = scores_numpy(vectors, head, matrices)
    with db:
        db.executemany("INSERT INTO assets VALUES (?, ?, ?)", zip(keys, libraries, taken.tolist(), strict=True))
        db.executemany("INSERT INTO embeddings VALUES (?, 'embedding/v1', 'embeddinggemma-2-740m', ?, '')",
                       ((key, vectors[i].astype("<f4").tobytes()) for i, key in enumerate(keys)))
        db.executemany("INSERT INTO memories_scores VALUES (?, ?, ?, ?)",
                       zip(keys, importance.tolist(), document.tolist(), nudity.tolist(), strict=True))
        db.executemany("INSERT INTO memories_bursts VALUES (?, ?)",
                       ((keys[a], keys[b]) for a, b in burst_pairs(libraries, taken, vectors)))
    db.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    db.close()


def table_bytes(path, table):
    db = sqlite3.connect(path)
    try:
        return db.execute("SELECT SUM(pgsize) FROM dbstat WHERE name = ?", (table,)).fetchone()[0]
    except sqlite3.OperationalError:  # no dbstat in this build
        return None
    finally:
        db.close()


# --- the index -------------------------------------------------------------------------------------------------------

PRODUCT_SETTINGS = {  # deploy/qdrant/config.yaml, as environment
    "QDRANT__STORAGE__WAL__WAL_CAPACITY_MB": "1",
    "QDRANT__STORAGE__PERFORMANCE__OPTIMIZER_CPU_BUDGET": "1",
    "QDRANT__STORAGE__OPTIMIZERS__DEFAULT_SEGMENT_NUMBER": "2",
    "QDRANT__STORAGE__OPTIMIZERS__MAX_OPTIMIZATION_THREADS": "1",
    "QDRANT__STORAGE__HNSW_INDEX__MAX_INDEXING_THREADS": "1",
}


TRAFFIC = {"requests": 0, "bytesOut": 0, "bytesIn": 0, "decodeS": 0.0}
STAGES = {}


class stage:
    """Adds the wall time of a block to STAGES[name]."""

    def __init__(self, name):
        self.name = name

    def __enter__(self):
        self.t = time.perf_counter()

    def __exit__(self, *_exc):
        STAGES[self.name] = round(STAGES.get(self.name, 0) + time.perf_counter() - self.t, 3)


def rest(method, path, body=None):
    """qc.rest, counting requests, bytes each way and the time spent decoding JSON."""
    data = None if body is None else json.dumps(body).encode()
    TRAFFIC["requests"] += 1
    TRAFFIC["bytesOut"] += len(data or b"")
    request = urllib.request.Request(f"http://127.0.0.1:{qc.HTTP_PORT}{path}", data=data, method=method,
                                     headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(request, timeout=600) as response:  # noqa: S310  the local Qdrant
            raw, status = response.read(), response.status
    except urllib.error.HTTPError as error:
        raw, status = error.read(), error.code
    TRAFFIC["bytesIn"] += len(raw)
    t = time.perf_counter()
    decoded = json.loads(raw or b"null")
    TRAFFIC["decodeS"] += time.perf_counter() - t
    return status, decoded


def check(status_body, what):
    status, body = status_body
    if status != 200:
        raise RuntimeError(f"{what}: {status} {body}")
    return body["result"]


def build_index(name, keys, libraries, taken, vectors):
    """A fresh Qdrant over its own storage with the library in it; stopped on return, ready to start cold."""
    server = qc.Server(name, PRODUCT_SETTINGS)
    server.start()
    try:
        check(rest("PUT", f"/collections/{COLLECTION}", {
            "vectors": {"size": vectors.shape[1], "distance": "Dot"},
            "hnsw_config": {"m": 0},  # the photo collection builds no graph (vector-index.md)
        }), "create")
        check(rest("PUT", f"/collections/{COLLECTION}/index", {"field_name": "library", "field_schema": "keyword"}), "index")
        check(rest("PUT", f"/collections/{COLLECTION}/index", {"field_name": "taken_at", "field_schema": "integer"}), "index")
        for start in range(0, len(keys), BATCH):
            rows = range(start, min(start + BATCH, len(keys)))
            check(rest("PUT", f"/collections/{COLLECTION}/points?wait=true", {"points": [
                {"id": i, "vector": vectors[i].tolist(), "payload": {"library": libraries[i], "taken_at": int(taken[i])}}
                for i in rows]}), "upsert")
        wait_green()
        wait_settled()
        disk = server.disk(COLLECTION)
    finally:
        server.stop()
    return disk


def wait_green(timeout=3600):
    deadline = time.time() + timeout
    while time.time() < deadline:
        info = check(rest("GET", f"/collections/{COLLECTION}"), "info")
        if info["status"] == "green" and info.get("optimizer_status") == "ok":
            return
        time.sleep(0.5)
    raise TimeoutError("collection not green")


MAX_SEGMENTS = 4  # the product's collection is long-lived: its optimiser has merged the upload's small segments


def wait_settled(timeout=3600):
    """Waits until the optimiser has merged the segments down to MAX_SEGMENTS (or stopped merging): a freshly
    uploaded collection is in dozens of small segments, which a long-lived index is not. Returns the count.

    After a restart Qdrant leaves such a collection grey (optimisations pending) until an update arrives; an
    empty optimizers_config patch is not one. Changing indexing_threshold and putting the product's value
    back rebuilds the optimisers, which then merge in seconds (60 segments, 3.8 GB on disk -> 3, 353 MB at
    109,249 points)."""
    for threshold in (10001, 10000):
        check(rest("PATCH", f"/collections/{COLLECTION}", {"optimizers_config": {"indexing_threshold": threshold}}),
              "nudge")
    deadline, last, since = time.time() + timeout, None, time.time()
    while time.time() < deadline:
        info = check(rest("GET", f"/collections/{COLLECTION}"), "info")
        count = info["segments_count"]
        if count <= MAX_SEGMENTS and info["status"] == "green":
            return count
        if count != last:
            last, since = count, time.time()
        elif time.time() - since > 600:
            return count
        time.sleep(2)
    return last


def settle_index(name):
    """Starts the existing index, lets it merge its segments, stops it; (segments, disk)."""
    server = qc.Server(name, PRODUCT_SETTINGS, fresh=False)
    server.start()
    try:
        segments = wait_settled()
        return segments, server.disk(COLLECTION)
    finally:
        server.stop()


def own_memory():
    """VmRSS and VmHWM of this process, MiB."""
    out = {}
    with open("/proc/self/status", encoding="ascii") as file:
        for line in file:
            name, _sep, value = line.partition(":")
            if name in ("VmRSS", "VmHWM"):
                out[name] = int(value.split()[0]) / 1024
    return out


def reset_peak():
    """Lets VmHWM start again from the current RSS (Linux: clear_refs 5), so it measures what follows."""
    with open("/proc/self/clear_refs", "w", encoding="ascii") as file:
        file.write("5")


def proc_cpu_s(pid):
    with open(f"/proc/{pid}/stat", encoding="ascii") as file:
        fields = file.read().rsplit(")", 1)[1].split()
    return (int(fields[11]) + int(fields[12])) / os.sysconf("SC_CLK_TCK")


# --- the three daily passes ----------------------------------------------------------------------------------------

def mmr_inputs(keys_c, vectors_c):
    """What selection does with the candidates' vectors: their pairwise cosines (MMR) and a liked-centroid score (L3)."""
    sims = vectors_c @ vectors_c.T
    centroid = vectors_c[:20].mean(axis=0)
    return float(sims.sum()), (vectors_c @ centroid)


def path_a(catalog, today):
    db = sqlite3.connect(catalog)
    with stage("scores"):
        rows = db.execute("SELECT object_id, importance, document, nudity FROM memories_scores").fetchall()
    with stage("bursts"):
        bursts = db.execute("SELECT earlier, later FROM memories_bursts").fetchall()
    with stage("candidates"):
        marks = ",".join("?" * len(today))
        found = db.execute(f"SELECT object_id, vector FROM embeddings WHERE derivation = 'embedding/v1' AND object_id IN ({marks})",  # noqa: S608  placeholders only; the values are bound
                           today).fetchall()
        by_key = dict(found)
        vectors_c = np.stack([np.frombuffer(by_key[key], dtype="<f4") for key in today])
    db.close()
    mmr_inputs(today, vectors_c)
    return {row[0]: row[1:] for row in rows}, {tuple(pair) for pair in bursts}, vectors_c


def path_c(catalog, today, head, matrices):
    with stage("readVectors"):
        db = sqlite3.connect(catalog)
        assets = db.execute("SELECT object_id, library, taken_at FROM assets ORDER BY rowid").fetchall()
        blobs = dict(db.execute("SELECT object_id, vector FROM embeddings WHERE derivation = 'embedding/v1'").fetchall())
        db.close()
        keys = [row[0] for row in assets]
        vectors = np.empty((len(keys), len(next(iter(blobs.values()))) // 4), dtype=np.float32)
        for i, key in enumerate(keys):
            vectors[i] = np.frombuffer(blobs[key], dtype="<f4")
        del blobs
    with stage("scores"):
        importance, document, nudity = scores_numpy(vectors, head, matrices)
    with stage("bursts"):
        libraries = [row[1] for row in assets]
        taken = np.asarray([row[2] for row in assets], dtype=np.int64)
        pairs = {(keys[a], keys[b]) for a, b in burst_pairs(libraries, taken, vectors)}
    with stage("candidates"):
        index = {key: i for i, key in enumerate(keys)}
        vectors_c = vectors[[index[key] for key in today]].copy()
    mmr_inputs(today, vectors_c)
    scores = {key: (importance[i], document[i], nudity[i]) for i, key in enumerate(keys)}
    return scores, pairs, vectors_c


def query_all(vector, limit):
    return check(rest("POST", f"/collections/{COLLECTION}/points/query",
                         {"query": vector.tolist(), "limit": limit, "with_payload": False}), "query")["points"]


def path_b(catalog, today, head, matrices, keys):
    """Qdrant was built over `keys` in this order: point id = row."""
    n = len(keys)
    w, b = head
    importance = np.full(n, np.nan)
    stage_scores = stage("scores")
    stage_scores.__enter__()
    for point in query_all(w.astype(np.float32), n):
        importance[point["id"]] = point["score"] + b
    out = {}
    for group in ("document", "nudity"):
        best = np.full(n, -np.inf)
        body = {"searches": [{"query": q.tolist(), "limit": n, "with_payload": False} for q in matrices[group]]}
        for result in check(rest("POST", f"/collections/{COLLECTION}/points/query/batch", body), "batch"):
            ids = np.fromiter((p["id"] for p in result["points"]), dtype=np.int64, count=len(result["points"]))
            values = np.fromiter((p["score"] for p in result["points"]), dtype=np.float64, count=len(ids))
            np.maximum.at(best, ids, values)
        out[group] = best
    stage_scores.__exit__()
    stage_bursts = stage("bursts")
    stage_bursts.__enter__()
    # burst neighbours: one filtered query per photo by its point id, sent in batches; library and time come
    # from the Catalog's assets
    db = sqlite3.connect(catalog)
    assets = db.execute("SELECT object_id, library, taken_at FROM assets ORDER BY rowid").fetchall()
    pairs = set()
    # Enough results for every photo the filter lets through, so dense bursts are not cut.
    limits = window_counts(assets)
    for start in range(0, n, NEIGHBOUR_BATCH):
        chunk = range(start, min(start + NEIGHBOUR_BATCH, n))
        searches = []
        for i in chunk:
            _key, lib, t = assets[i]
            searches.append({"query": i, "limit": limits[i],  # by point id: Qdrant uses the stored vector
                             "with_payload": ["taken_at"], "score_threshold": STACK_COSINE,
                             "filter": {"must": [{"key": "library", "match": {"value": lib}},
                                                 {"key": "taken_at", "range": {"gte": t - WINDOW_S, "lte": t}}]}})
        results = check(rest("POST", f"/collections/{COLLECTION}/points/query/batch", {"searches": searches}), "bursts")
        for i, result in zip(chunk, results, strict=True):
            t = assets[i][2]
            for point in result["points"]:
                j = point["id"]
                if j == i:
                    continue
                tj = point["payload"]["taken_at"]
                if (tj, j) < (t, i):  # earlier in (time, row) order, as burst_pairs counts each pair once
                    pairs.add((keys[j], keys[i]))
    db.close()
    stage_bursts.__exit__()
    with stage("candidates"):
        index = {key: i for i, key in enumerate(keys)}
        ids = [index[key] for key in today]
        got = check(rest("POST", f"/collections/{COLLECTION}/points", {"ids": ids, "with_vector": True}), "retrieve")
        by_id = {p["id"]: p["vector"] for p in got}
        vectors_c = np.asarray([by_id[i] for i in ids], dtype=np.float32)
    mmr_inputs(today, vectors_c)
    scores = {key: (importance[i], out["document"][i], out["nudity"][i]) for i, key in enumerate(keys)}
    return scores, pairs, vectors_c


# --- path A's indexing-time work -------------------------------------------------------------------------------------

def ingest_a(catalog, head, matrices, sample):
    """Per photo: score it, find its burst partners among the Catalog's photos 30 seconds either side, store
    the numbers and the links to those partners (earlier first, as burst_pairs orders them). Timed for `sample`
    photos, each as the product would on indexing it: the Catalog holds every link already, so the photo's own
    are taken out first, untimed, and the table is the same again afterwards."""
    w, b = head
    db = sqlite3.connect(catalog)
    times = []
    for key in sample:
        with db:
            db.execute("DELETE FROM memories_bursts WHERE earlier = ? OR later = ?", (key, key))
        started = time.perf_counter()
        vector = np.frombuffer(db.execute("SELECT vector FROM embeddings WHERE object_id = ?", (key,)).fetchone()[0], "<f4")
        imp = float(vector.astype(np.float64) @ w + b)
        doc = float((matrices["document"] @ vector).max())
        nud = float((matrices["nudity"] @ vector).max())
        lib, t, row = db.execute("SELECT library, taken_at, rowid FROM assets WHERE object_id = ?", (key,)).fetchone()
        near = db.execute("""SELECT a.taken_at, a.rowid, e.object_id, e.vector
                             FROM assets a JOIN embeddings e ON e.object_id = a.object_id
                             WHERE a.library = ? AND a.taken_at BETWEEN ? AND ? AND a.object_id != ?""",
                          (lib, t - WINDOW_S, t + WINDOW_S, key)).fetchall()
        links = [(other, key) if (when, number) < (t, row) else (key, other) for when, number, other, blob in near
                 if float(np.frombuffer(blob, "<f4") @ vector) >= STACK_COSINE]
        with db:
            db.execute("INSERT OR REPLACE INTO memories_scores VALUES (?, ?, ?, ?)", (key, imp, doc, nud))
            db.executemany("INSERT INTO memories_bursts VALUES (?, ?)", links)
        times.append((time.perf_counter() - started) * 1000)
    db.close()
    return {"photos": len(times), "msMedian": round(statistics.median(times), 3),
            "msP95": round(sorted(times)[int(0.95 * len(times)) - 1], 3)}


# --- running one path in a child -----------------------------------------------------------------------------------

def child(args):
    """One path over one size; prints its measurements as JSON on the last line."""
    import resource

    head = tuple(np.load(args.head)[k] for k in ("w", "b"))
    head = (head[0].astype(np.float64), float(head[1]))
    matrices = queries(args.model_dir)
    with open(os.path.join(args.work, f"{args.size}-keys.json"), encoding="utf-8") as file:
        keys = json.load(file)
    today = candidates(keys)
    catalog = os.path.join(args.work, f"{args.size}.sqlite")
    report = {}
    qdrant = None
    if args.path == "B":
        qdrant = qc.Server(f"{args.size}", PRODUCT_SETTINGS, fresh=False)
        qdrant.evict()
    reset_peak()
    before = own_memory()["VmRSS"]
    usage0 = resource.getrusage(resource.RUSAGE_SELF)
    started = time.perf_counter()
    if args.path == "B":
        report["qdrantStart"] = {k: round(v, 3) for k, v in qdrant.start().items()}
        q_cpu0 = proc_cpu_s(qdrant.process.pid)
    try:
        if args.path == "A":
            result = path_a(catalog, today)
        elif args.path == "B":
            result = path_b(catalog, today, head, matrices, keys)
        else:
            result = path_c(catalog, today, head, matrices)
        wall = time.perf_counter() - started
        usage1 = resource.getrusage(resource.RUSAGE_SELF)
        if qdrant:
            report["qdrantCpuS"] = round(proc_cpu_s(qdrant.process.pid) - q_cpu0, 3)
            report["qdrantMemMiB"] = qdrant.memory()
    finally:
        if qdrant:
            qdrant.stop()
    report.update({
        "wallS": round(wall, 3),
        "cpuS": round(usage1.ru_utime + usage1.ru_stime - usage0.ru_utime - usage0.ru_stime, 3),
        "rssBeforeMiB": round(before, 1),
        "peakMiB": round(own_memory()["VmHWM"], 1),
        "peakAboveBeforeMiB": round(own_memory()["VmHWM"] - before, 1),
        "stagesS": dict(STAGES),
        "traffic": {**TRAFFIC, "decodeS": round(TRAFFIC["decodeS"], 3)},
    })
    if args.path == "A" and args.ingest:
        report["ingestPerPhoto"] = ingest_a(catalog, head, matrices, sorted(keys)[:INGEST_SAMPLE])
    scores, pairs, vectors_c = result
    np.savez(os.path.join(args.work, f"{args.size}-{args.path}-out.npz"),
             keys=np.asarray(sorted(scores)), scores=np.asarray([scores[k] for k in sorted(scores)], dtype=np.float64),
             pairs=np.asarray(sorted(pairs)), cand=vectors_c)
    print(json.dumps(report))


def compare(work, size):
    """Max absolute difference of B and C from A, and whether the burst pairs and candidates' vectors agree."""
    a = np.load(os.path.join(work, f"{size}-A-out.npz"))
    out = {}
    for path in ("B", "C"):
        other = np.load(os.path.join(work, f"{size}-{path}-out.npz"))
        same_keys = bool(np.array_equal(a["keys"], other["keys"]))
        diff = float(np.max(np.abs(a["scores"] - other["scores"]))) if same_keys else None
        out[path] = {"sameKeys": same_keys, "maxScoreDiff": diff,
                     "scoresAgree": same_keys and diff is not None and diff <= TOL,
                     "burstPairsEqual": bool(np.array_equal(a["pairs"], other["pairs"])),
                     "burstPairs": len(other["pairs"]),
                     "candidateVectorsEqual": bool(np.allclose(a["cand"], other["cand"], atol=1e-7))}
    return out


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--work", required=True, help="a directory on WSL's own disk for the Catalogs and indexes")
    parser.add_argument("--model-dir", required=True)
    parser.add_argument("--signals", required=True)
    parser.add_argument("--head", required=True)
    parser.add_argument("--out")
    parser.add_argument("--sizes", default="all,all3,all7")
    parser.add_argument("--repeats", type=int, default=3)
    parser.add_argument("--paths", default="A,B,C")
    parser.add_argument("--reuse", action="store_true", help="keep the Catalogs and indexes of an earlier run")
    parser.add_argument("--child", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--path", help=argparse.SUPPRESS)
    parser.add_argument("--size", help=argparse.SUPPRESS)
    parser.add_argument("--ingest", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.child:
        child(args)
        return
    os.makedirs(args.work, exist_ok=True)
    head = np.load(args.head)
    head = (head["w"].astype(np.float64), float(head["b"]))
    matrices = queries(args.model_dir)
    base = base_photos(args.model_dir, args.signals)
    qdrant_version = subprocess.run([qc.BINARY, "--version"], capture_output=True, text=True, check=False).stdout.strip()
    report = {"host": platform.platform(), "python": platform.python_version(), "numpy": np.__version__,
              "sqlite": sqlite3.sqlite_version, "qdrant": qdrant_version, "cpus": len(os.sched_getaffinity(0)),
              "candidates": CANDIDATES, "queries": {g: int(m.shape[0]) for g, m in matrices.items()}, "sizes": {}}
    for size in args.sizes.split(","):
        keys, libraries, taken, vectors = library(base, COPIES[size])
        with open(os.path.join(args.work, f"{size}-keys.json"), "w", encoding="utf-8") as file:
            json.dump(keys, file)
        catalog = os.path.join(args.work, f"{size}.sqlite")
        built_catalog = built_index = None
        if args.reuse:
            segments, disk = settle_index(size)
        else:
            t0 = time.perf_counter()
            build_catalog(catalog, keys, libraries, taken, vectors, head, matrices)
            built_catalog = round(time.perf_counter() - t0, 1)
            t0 = time.perf_counter()
            disk = build_index(size, keys, libraries, taken, vectors)
            built_index = round(time.perf_counter() - t0, 1)
            segments, disk = settle_index(size)
        entry = {"photos": len(keys), "catalogBuildS": built_catalog, "indexBuildS": built_index,
                 "indexSegments": segments, "indexDiskMiB": disk, "scoresTableBytes": table_bytes(catalog, "memories_scores"),
                 "burstsTableBytes": table_bytes(catalog, "memories_bursts"),
                 "embeddingsTableBytes": table_bytes(catalog, "embeddings"), "runs": {}}
        del vectors
        for path in args.paths.split(","):
            runs = []
            for repeat in range(args.repeats):
                command = [sys.executable, "-m", "eval.memories_vector_paths", "--child", "--path", path, "--size", size,
                           "--work", args.work, "--model-dir", args.model_dir, "--signals", args.signals, "--head", args.head]
                if path == "A" and repeat == 0:
                    command.append("--ingest")
                done = subprocess.run(command, capture_output=True, text=True, check=False)
                if done.returncode != 0:
                    raise RuntimeError(f"{size} {path}: {done.stderr[-3000:]}")
                runs.append(json.loads(done.stdout.strip().splitlines()[-1]))
                print(size, path, repeat, runs[-1], flush=True)
            entry["runs"][path] = runs
        entry["agreement"] = compare(args.work, size)  # against the A and C outputs of this or an earlier run
        print(size, "agreement", entry["agreement"], flush=True)
        report["sizes"][size] = entry
        if args.out:
            with open(args.out, "w", encoding="utf-8") as file:
                json.dump(report, file, ensure_ascii=False, indent=1)
    print(json.dumps(report, ensure_ascii=False))


if __name__ == "__main__":
    main()
