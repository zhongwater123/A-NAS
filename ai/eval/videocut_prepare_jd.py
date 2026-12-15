"""Build the read-only VideoCut search bundle from local, pinned files."""
import argparse
import hashlib
import io
import tarfile
from pathlib import Path

SEGMENTER = ("__init__.py", "_compat.py", "dict.txt", "finalseg/__init__.py", "finalseg/prob_emit.py",
             "finalseg/prob_start.py", "finalseg/prob_trans.py")

FILES = {
    "complete.safetensors": "354763b9b1357bc9c44f62c6be2276321081ed2567773608c0d0785b61d5a026",
    "tokenizer.json": "48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26",
}
JIEBA = "055ca12f62674fafed09427f176506079bc135638a14e23e25be909131928db2"
BUNDLE = "30b2a29023b24b38a0d6f7d1a9468f582e598c552fa5cec46cf260857fbad6e2"


def check(path, digest):
    with path.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != digest:
            raise ValueError(f"unexpected SHA-256: {path}")


def prepare(model, jieba, output):
    if output.exists():
        raise FileExistsError(output)
    check(jieba, JIEBA)
    for name, digest in FILES.items():
        check(model / name, digest)

    def add(bundle, name, data):
        entry = tarfile.TarInfo("videocut-jd/" + name)
        entry.size = len(data)
        bundle.addfile(entry, io.BytesIO(data))

    # Only the search-mode segmenter and dictionaries. Never execute setup.py.
    partial = output.with_name(output.name + ".partial")
    # Left by a run that was killed before it could clean up.
    partial.unlink(missing_ok=True)
    target = partial.open("xb")
    try:
        with (
            target,
            tarfile.open(fileobj=target, mode="w", format=tarfile.USTAR_FORMAT) as bundle,
            tarfile.open(jieba) as source,
        ):
            add(bundle, "model.safetensors", (model / "complete.safetensors").read_bytes())
            add(bundle, "tokenizer.json", (model / "tokenizer.json").read_bytes())
            for member in SEGMENTER:
                with source.extractfile("jieba-0.42.1/jieba/" + member) as stream:
                    add(bundle, "jieba/" + member, stream.read())
        check(partial, BUNDLE)
        partial.rename(output)
    except BaseException:
        partial.unlink(missing_ok=True)
        raise


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for arg in ("model", "jieba", "output"):
        parser.add_argument(arg, type=Path)
    args = parser.parse_args()
    prepare(args.model, args.jieba, args.output)
