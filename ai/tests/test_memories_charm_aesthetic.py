"""Charm's checkpoint check, with a stand-in for torch's pickle scanner (no torch or weights needed)."""

import sys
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


if __name__ == "__main__":
    unittest.main()
