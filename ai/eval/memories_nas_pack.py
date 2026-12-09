"""Packs stage 7's Experimental NAS bench of the album-memories experiment (development only).

Builds the directory memories_nas_bench.sh runs from, so the NAS gets exactly
the code and data that produced the development-machine numbers:

- a/: eval-a's ai/eval and internal/photos/textroute/route.json at A_COMMIT
  (memories_signals reads route.json when it is imported), for the cost step;
- b/: the same from eval-b at B_COMMIT, the stage 5 v4 configuration with the
  初 fix, for the generate step;
- data/: B's camroll signals, stacks and trips, camroll's vectors, the
  importance head, stage6-stories.json, and camroll-yfcc20/<user>/images/ with
  the photos of those stories only (picks and covers);
- memories_nas_bench.sh, and MANIFEST.txt with every file's size and SHA-256.

llama/ and models/ are left out: the NAS already has the delivered llama-server
build and Qwen3.5-4B files; copy or link them in. Code comes from git archive,
never from a working tree, so a dirty checkout cannot slip in.

    python -m eval.memories_nas_pack --out D:\\A-NAS-datasets\\nas-bench\\memories \\
        --b-repo ..\\..\\eval-b [--a-commit HEAD] [--b-commit 8dcde709]
"""

import argparse
import hashlib
import io
import json
import os
import shutil
import subprocess
import tarfile

from eval import datasets, memories_data

HERE = os.path.dirname(os.path.abspath(__file__))
A_REPO = os.path.normpath(os.path.join(HERE, "..", ".."))
B_COMMIT = "8dcde709"
CODE = ("ai/eval", "internal/photos/textroute/route.json")
VECTORS = "embeddinggemma-2-740m@e7a8a2204b91+mediapipe-1.1.0+tok70+l2-e512"


def archive(repo, commit, target):
    """Unpacks CODE at `commit` of `repo` into `target`; returns the full commit id."""
    full = subprocess.run(["git", "-C", repo, "rev-parse", commit], check=True, capture_output=True,  # noqa: S607  a development tool, git from PATH
                          text=True).stdout.strip()
    data = subprocess.run(["git", "-C", repo, "archive", "--format=tar", full, *CODE], check=True,  # noqa: S607  a development tool, git from PATH
                          capture_output=True).stdout
    with tarfile.open(fileobj=io.BytesIO(data)) as tar:
        tar.extractall(target, filter="data")
    return full


def story_photos(stories):
    """{user: [photo id, ...]} of every pick and cover of the stories."""
    out = {}
    for story in stories:
        keys = {*story["picks"], story["cover"]}
        out.setdefault(story["user"], set()).update(memories_data.split_key(k)[1] for k in keys)
    return {user: sorted(ids) for user, ids in out.items()}


def copy_photos(stories, target, base=None):
    count = 0
    for user, ids in story_photos(stories).items():
        folder = os.path.join(target, memories_data.CAMROLL, user, "images")
        os.makedirs(folder, exist_ok=True)
        with memories_data.Archive(user, base) as photos:
            for photo_id in ids:
                with open(os.path.join(folder, f"{photo_id}.jpg"), "wb") as file:
                    file.write(photos.read(photo_id))
                count += 1
    return count


def manifest(root):
    lines = []
    for directory, _dirs, files in sorted(os.walk(root)):
        for name in sorted(files):
            path = os.path.join(directory, name)
            if name == "MANIFEST.txt":
                continue
            with open(path, "rb") as file:
                digest = hashlib.sha256(file.read()).hexdigest()
            lines.append(f"{digest}  {os.path.getsize(path):>10}  {os.path.relpath(path, root).replace(os.sep, '/')}")
    return lines


def main():
    runs = os.path.join(datasets.ROOT, "runs", "memories")
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--out", required=True, help="an empty or missing directory")
    parser.add_argument("--b-repo", required=True, help="eval-b's worktree (any checkout of its branch)")
    parser.add_argument("--a-commit", default="HEAD")
    parser.add_argument("--b-commit", default=B_COMMIT)
    parser.add_argument("--stories", default=os.path.join(runs, "stage6-stories.json"))
    parser.add_argument("--head", default=os.path.join(os.path.dirname(datasets.ROOT), "A-NAS-models", "importance-head",
                                                       "cufed-ridge-v1.npz"))
    args = parser.parse_args()
    if os.path.isdir(args.out) and os.listdir(args.out):
        raise SystemExit(f"{args.out} is not empty")
    data = os.path.join(args.out, "data")
    os.makedirs(data, exist_ok=True)
    commits = {"a": archive(A_REPO, args.a_commit, os.path.join(args.out, "a")),
               "b": archive(args.b_repo, args.b_commit, os.path.join(args.out, "b"))}
    for name in ("camroll-signals.csv", "camroll-stacks.json", "camroll-trips.json"):
        shutil.copy2(os.path.join(runs, name), os.path.join(data, name))
    shutil.copy2(args.stories, os.path.join(data, "stage6-stories.json"))
    shutil.copy2(args.head, os.path.join(data, "importance-head.npz"))
    vectors = os.path.join(datasets.ROOT, "cache", VECTORS)
    os.makedirs(os.path.join(data, "vectors"))
    for path in memories_data.cache_files(vectors, "camroll"):
        shutil.copy2(path, os.path.join(data, "vectors", os.path.basename(path)))
    with open(args.stories, encoding="utf-8") as file:
        photos = copy_photos(json.load(file), data)
    shutil.copy2(os.path.join(args.out, "a", "ai", "eval", "memories_nas_bench.sh"),
                 os.path.join(args.out, "memories_nas_bench.sh"))
    lines = [f"commit a {commits['a']}", f"commit b {commits['b']}", *manifest(args.out)]
    with open(os.path.join(args.out, "MANIFEST.txt"), "w", encoding="utf-8", newline="\n") as file:
        file.write("\n".join(lines) + "\n")
    print(f"a {commits['a'][:8]}, b {commits['b'][:8]}, {photos} photos, {len(lines) - 2} files -> {args.out}")


if __name__ == "__main__":
    main()
