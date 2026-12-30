"""Stage 7's measurement of the daily pass and the synthetic libraries it runs on."""

import contextlib
import io
import json
import os
import tempfile
import unittest
from unittest import mock

try:
    import numpy as np
    import PIL  # noqa: F401
except ImportError:  # make ai-test runs on the standard library; the evaluation needs these
    raise unittest.SkipTest("the evaluation needs NumPy and Pillow") from None

from eval import memories_cost as cost, memories_select as select, memories_synth as synth
from tests.test_memories_pipeline import library


class CostTest(unittest.TestCase):
    def test_a_synthetic_library_has_the_size_asked_and_the_shapes_the_pass_reads(self):
        photos, stacks, trips = synth.library(2000, seed=1, years=4)
        by_key = {p.key: p for p in photos}
        self.assertEqual((len(photos), len(by_key)), (2000, 2000))
        self.assertTrue(stacks and all(set(s) <= set(by_key) and len(s) > 1 for s in stacks))
        self.assertTrue(trips and all(set(t["photos"]) <= set(by_key) for t in trips))
        self.assertTrue(any(p.faces for p in photos))
        self.assertAlmostEqual(float(np.linalg.norm(photos[0].vector)), 1.0, places=4)
        first, second = (by_key[key] for key in stacks[0][:2])  # near copies, as a burst is
        self.assertGreater(float(first.vector @ second.vector), select.BURST_COS)
        self.assertLessEqual((first.phash ^ second.phash).bit_count(), 1)
        again, _, _ = synth.library(2000, seed=1, years=4)  # the same seed, the same library on every machine
        self.assertEqual([p.key for p in again], [p.key for p in photos])
        self.assertTrue(np.array_equal(again[-1].vector, photos[-1].vector))

    def test_one_library_reports_the_daily_pass(self):
        row = cost.measure("u", library(), [], [], (np.ones(8) / 8, 0.0), {"sharpness": 0.5, "importance": 0.5})
        self.assertEqual((row["photos"], row["today"], row["stories_considered"]["events"]), (20, "2025-01-01", 2))
        self.assertGreaterEqual(row["daily_cpu_s"], 0)
        made = synth.library(2000, seed=2, years=3)
        row = cost.measure("s", *made, synth.head(), dict(select.WEIGHTS), cost.adopted_rules())
        self.assertGreater(min(row["stories_considered"].values()), 0)  # events and trips

    def test_every_size_runs_in_a_child_held_to_one_thread_and_the_report_is_written(self):
        line = json.dumps({"size": "synthetic:10", "after_loading_peak_mib": 1, "final_peak_mib": 2, "threads": 1,
                           "libraries": [{"library": "s", "photos": 10, "daily_cpu_s": 0.1}]})
        with tempfile.TemporaryDirectory() as folder, \
                mock.patch.object(cost.subprocess, "run") as run, \
                mock.patch.object(cost.os, "sched_getaffinity", create=True, return_value={0}), \
                mock.patch("sys.argv",
                           ["memories_cost", "--synthetic", "10", "--out", os.path.join(folder, "c.json")]), \
                contextlib.redirect_stdout(io.StringIO()):
            run.return_value = mock.Mock(returncode=0, stdout=line + "\n")
            cost.main()
            with open(os.path.join(folder, "c.json"), encoding="utf-8") as file:
                self.assertEqual(json.load(file)["summary"], [{"size": "synthetic:10", "photos": 10, "daily_cpu_s": 0.1,
                                                               "threads": 1, "peak_mib": 2, "after_loading_mib": 1}])
        self.assertEqual(run.call_args.kwargs["env"], {**os.environ, "OPENBLAS_NUM_THREADS": "1"})


if __name__ == "__main__":
    unittest.main()
