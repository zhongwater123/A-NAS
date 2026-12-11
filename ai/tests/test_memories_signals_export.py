import json
import os
import unittest

try:
    import numpy as np
    import PIL  # noqa: F401
except ImportError:  # make ai-test runs on the standard library; the evaluation needs these
    raise unittest.SkipTest("the evaluation needs NumPy and Pillow") from None

from eval import importance_head, memories_signals as signals, memories_signals_export as export

FIXTURE = os.path.join(os.path.dirname(__file__), "..", "..", "internal", "photos", "memories", "testdata",
                       "vectors.json")
DIMENSIONS = 8


def unit(rng, n):
    v = rng.normal(size=n)
    return v / np.linalg.norm(v)


def fixture(seed=7):
    """Small vectors (8 dimensions) over the real phrase lists, with the
    experiment's scores for each photo: what internal/photos/memories checks."""
    rng = np.random.default_rng(seed)
    head = (rng.normal(size=DIMENSIONS) / 4, 0.5)
    config = export.build(head, "test-model")
    queries = {text: unit(rng, DIMENSIONS).astype(np.float32) for group in config["queries"].values() for text in group}
    matrices = {group: np.stack([queries[t] for t in texts]) for group, texts in config["queries"].items()}
    photos = []
    for _ in range(6):
        vector = unit(rng, DIMENSIONS).astype(np.float32)
        values = signals.vector_signals(vector.astype(np.float64), matrices)
        values["importance"] = importance_head.predict(head, vector)
        photos.append({"vector": vector.tolist(), "values": values})
    return {"signals": config, "queryVectors": {t: v.tolist() for t, v in queries.items()}, "photos": photos}


class ExportTest(unittest.TestCase):
    def test_the_export_carries_every_group_and_line(self):
        config = export.build((np.ones(4), 0.25), "m")
        self.assertEqual(config["model"], "m")
        self.assertEqual(config["head"], {"weights": [1.0] * 4, "bias": 0.25})
        self.assertEqual(set(config["queries"]), {"document", "aesthetic_positive", "aesthetic_negative", "nudity",
                                                  "injury"})
        self.assertNotIn("书页", config["queries"]["document"])
        self.assertEqual(config["lines"], {"document": 0.72, "nudity": 0.6723})

    def test_the_go_fixture_is_the_experiments_scores(self):
        """internal/photos/memories reads the same file (docs/development/testing.md#跨进程契约)."""
        with open(FIXTURE, encoding="utf-8") as file:
            self.assertEqual(json.load(file), json.loads(json.dumps(fixture())))


if __name__ == "__main__":
    if os.environ.get("WRITE_FIXTURE"):
        with open(FIXTURE, "w", encoding="utf-8", newline="\n") as file:
            json.dump(fixture(), file, ensure_ascii=False, indent=1)
            file.write("\n")
    else:
        unittest.main()
