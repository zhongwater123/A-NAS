"""Charm's checkpoint check, with a stand-in for torch's pickle scanner (no torch or weights needed)."""

import contextlib
import csv
import io
import os
import sys
import tempfile
import types
import unittest
from unittest import mock

from eval import memories_charm_aesthetic as charm


def scanner(names):
    torch = types.ModuleType("torch")
    torch.serialization = types.SimpleNamespace(get_unsafe_globals_in_checkpoint=lambda _path: list(names))
    return mock.patch.dict(sys.modules, {"torch": torch})


class CheckTest(unittest.TestCase):
    def test_the_published_checkpoints_names_pass(self):
        with scanner(sorted(charm.SAFE_GLOBALS)):
            self.assertEqual(charm.check("para_charm.pth"), [])

    def test_a_name_sharing_a_safe_prefix_is_refused(self):
        tampered = ["builtins.setattr", "numpy.testing._private.utils.runstring", "torch.load",
                    "transformers.models.dinov2.modeling_dinov2.Dinov2LayerEvil", "model.Model.__reduce__",
                    "_codecs.encode", "collections.OrderedDict.fromkeys", "os.system", "model.Model"]
        with scanner(tampered):
            self.assertEqual(charm.check("para_charm.pth"), tampered[:-1])


class RunHeadTest(unittest.TestCase):
    def test_a_head_writes_its_own_file_and_resumes_without_loading_when_done(self):
        todo = [(f"cufed:a/{i}", f"{i}.jpg") for i in range(3)]
        tokenizer = types.SimpleNamespace(preprocess=lambda path: (path, None, None))
        with tempfile.TemporaryDirectory() as folder, contextlib.redirect_stdout(io.StringIO()), \
                mock.patch.object(charm, "load", return_value="model") as load, \
                mock.patch.object(charm, "score", side_effect=lambda _model, _name, path, _pos, _mask: float(path[0])):
            out = os.path.join(folder, "charm-para.csv")
            charm.run_head("para", "weights", todo[:2], out, tokenizer)
            charm.run_head("para", "weights", todo, out, tokenizer)
            charm.run_head("para", "weights", todo, out, tokenizer)
            with open(out, encoding="utf-8", newline="") as file:
                rows = list(csv.DictReader(file))
        self.assertEqual(load.call_count, 2)
        self.assertEqual(rows, [{"key": f"cufed:a/{i}", "charm_para": f"{i}.0000"} for i in range(3)])


if __name__ == "__main__":
    unittest.main()
