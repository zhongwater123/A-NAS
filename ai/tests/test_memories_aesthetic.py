"""One aesthetic model at a time, each into its own file, with stand-ins for the models."""

import contextlib
import csv
import gc
import io
import os
import tempfile
import unittest
import weakref

from eval import memories_aesthetic as aesthetic

alive = weakref.WeakSet()  # the models in memory


class Model:
    """Logs how many others are in memory when it is loaded."""

    def __init__(self, name, log):
        gc.collect()
        log.append(("load", name, len(alive)))
        alive.add(self)
        self.name, self.log = name, log

    def score(self, paths):
        self.log.append(("score", self.name, len(paths)))
        return [None if path == "broken.jpg" else float(len(path)) for path in paths]


def rows(path):
    with open(path, encoding="utf-8", newline="") as file:
        return list(csv.reader(file))


class RunModelsTest(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.out = os.path.join(self.folder.name, "scores.csv")
        self.log = []

    def run_models(self, todo, names=("a", "b"), score=Model.score):
        with contextlib.redirect_stdout(io.StringIO()):
            aesthetic.run_models([(name, lambda name=name: Model(name, self.log), score, batch)
                                  for name, batch in zip(names, (1, 2), strict=True)], todo, self.out)

    def test_one_model_scores_every_photo_before_the_next_is_loaded(self):
        self.run_models([("k1", "1.jpg"), ("k2", "broken.jpg"), ("k3", "333.jpg")])
        self.assertEqual(self.log, [("load", "a", 0), ("score", "a", 1), ("score", "a", 1), ("score", "a", 1),
                                    ("load", "b", 0), ("score", "b", 2), ("score", "b", 1)])
        self.assertEqual(rows(self.out), [["key", "a", "b"], ["k1", "5.00000", "5.00000"], ["k2", "", ""],
                                          ["k3", "7.00000", "7.00000"]])

    def test_it_resumes_where_it_stopped(self):
        todo = [("k1", "1.jpg"), ("k2", "2.jpg"), ("k3", "3.jpg")]

        def stop_in_b(model, paths):
            if model.name == "b" and paths == ["3.jpg"]:
                raise KeyboardInterrupt
            return model.score(paths)

        with self.assertRaises(KeyboardInterrupt):
            self.run_models(todo, score=stop_in_b)
        self.assertFalse(os.path.exists(self.out))
        self.log.clear()
        self.run_models(todo)  # a is done and is not loaded again; b has one photo left
        self.assertEqual(self.log, [("load", "b", 0), ("score", "b", 1)])
        self.assertEqual([row[0] for row in rows(self.out)], ["key", "k1", "k2", "k3"])
        self.log.clear()
        self.run_models(todo)
        self.assertEqual(self.log, [])
        self.run_models([*todo, ("k4", "4.jpg")])  # a new photo is added to the same file
        self.assertEqual([row[0] for row in rows(self.out)], ["key", "k1", "k2", "k3", "k4"])

    def test_a_file_left_empty_gets_its_header(self):
        for name in ("scores-a.csv", "scores.csv"):  # stopped between opening the file and writing to it
            open(os.path.join(self.folder.name, name), "w", encoding="utf-8").close()
        self.run_models([("k1", "1.jpg")])
        self.assertEqual(rows(self.out), [["key", "a", "b"], ["k1", "5.00000", "5.00000"]])

    def test_half_a_row_left_by_a_stopped_run_is_scored_again(self):
        todo = [("k1", "1.jpg"), ("k2", "22.jpg"), ("k3", "333.jpg")]
        whole = [["key", "a", "b"], ["k1", "5.00000", "5.00000"], ["k2", "6.00000", "6.00000"], ["k3", "7.00000", "7.00000"]]
        for half in ("k2,6.0", "k2", "k2,6.00000\r"):  # stopped in the value, in the key, in the line end
            with self.subTest(half=half):
                for name in ("scores-a.csv", "scores-b.csv", "scores.csv"):
                    if os.path.exists(path := os.path.join(self.folder.name, name)):
                        os.remove(path)
                with open(os.path.join(self.folder.name, "scores-a.csv"), "w", encoding="utf-8", newline="") as file:
                    file.write("key,a\r\nk1,5.00000\r\n" + half)
                with contextlib.redirect_stderr(io.StringIO()) as said:
                    self.run_models(todo)
                self.assertEqual(rows(self.out), whole)
                self.assertIn("scores-a.csv: dropped half a row", said.getvalue())
        with open(self.out, "rb+") as file:  # the same in the merged output
            file.truncate(os.path.getsize(self.out) - 9)
        with contextlib.redirect_stderr(io.StringIO()):
            self.run_models(todo)
        self.assertEqual(rows(self.out), whole)

    def test_other_columns_are_refused(self):
        self.run_models([("k1", "1.jpg")])
        with self.assertRaisesRegex(SystemExit, "other columns"):
            self.run_models([("k1", "1.jpg")], names=("a", "c"))


if __name__ == "__main__":
    unittest.main()
