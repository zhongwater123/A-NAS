import contextlib
import io
import json
import os
import tempfile
import unittest
from unittest import mock

try:
    import numpy as np
except ImportError:  # make ai-test runs on the standard library; the evaluation needs NumPy
    raise unittest.SkipTest("the evaluation needs NumPy") from None

from eval import memories_cost, memories_pipeline as pipeline, memories_select as select, memories_synth as synth


class LibraryTest(unittest.TestCase):
    def test_a_library_has_the_size_asked_and_the_shapes_the_pass_reads(self):
        photos, stacks, trips = synth.library(3000, seed=1, years=4)
        self.assertEqual(len(photos), 3000)
        self.assertEqual(len({p.key for p in photos}), 3000)
        keys = {p.key for p in photos}
        self.assertTrue(stacks and all(set(s) <= keys and len(s) > 1 for s in stacks))
        self.assertTrue(trips and all(set(t["photos"]) <= keys for t in trips))
        self.assertEqual(photos[0].vector.shape, (synth.DIM,))
        self.assertAlmostEqual(float(np.linalg.norm(photos[0].vector)), 1.0, places=4)
        first, second = (next(p for p in photos if p.key == k) for k in stacks[0][:2])
        self.assertGreater(float(first.vector @ second.vector), select.BURST_COS)
        self.assertLessEqual(bin(first.phash ^ second.phash).count("1"), 1)
        self.assertTrue(any(p.faces for p in photos))

    def test_the_same_seed_gives_the_same_library(self):
        a, _, _ = synth.library(500, seed=7, years=2)
        b, _, _ = synth.library(500, seed=7, years=2)
        self.assertEqual([p.key for p in a], [p.key for p in b])
        self.assertTrue(np.array_equal(a[-1].vector, b[-1].vector))

    def test_the_daily_pass_runs_on_it_with_the_adopted_rules(self):
        photos, stacks, trips = synth.library(2000, seed=2, years=3)
        row = memories_cost.measure("s", photos, stacks, trips, synth.head(), dict(select.WEIGHTS),
                                    memories_cost.adopted_rules())
        self.assertGreater(row["stories_considered"]["events"], 0)
        self.assertGreater(row["stories_considered"]["trips"], 0)
        self.assertEqual(set(memories_cost.adopted_rules()) - set(pipeline.run_user.__code__.co_varnames), set())


class ThreadTest(unittest.TestCase):
    def test_every_size_runs_in_a_child_held_to_one_thread(self):
        row = {"library": "s", "photos": 10, "daily_cpu_s": 0.1}
        line = json.dumps({"size": "synthetic:10", "after_loading_peak_mib": 1, "final_peak_mib": 2, "threads": 1,
                           "libraries": [row]})
        with tempfile.TemporaryDirectory() as folder, \
                mock.patch.object(memories_cost.subprocess, "run",
                                  return_value=mock.Mock(returncode=0, stdout=line + "\n")) as run, \
                mock.patch.object(memories_cost.os, "sched_getaffinity", create=True, return_value={0}), \
                mock.patch("sys.argv", ["memories_cost", "--synthetic", "10", "--out", os.path.join(folder, "c.json")]), \
                contextlib.redirect_stdout(io.StringIO()):
            memories_cost.main()
            with open(os.path.join(folder, "c.json"), encoding="utf-8") as file:
                self.assertEqual(json.load(file)["summary"][0]["threads"], 1)
        env = run.call_args.kwargs["env"]
        self.assertEqual(env["OPENBLAS_NUM_THREADS"], "1")
        self.assertLessEqual(set(os.environ), set(env))


if __name__ == "__main__":
    unittest.main()
