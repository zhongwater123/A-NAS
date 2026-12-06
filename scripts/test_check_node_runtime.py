"""What scripts/check-node-runtime.sh says of node, and of the Node npm runs, before npm installs anything.

node and npm are stand-ins on PATH: node reports NODE_PLATFORM, npm answers its runtime probe with the path of a
second stand-in, which reports NPM_NODE_PLATFORM; "broken" makes either fail to run.
"""

import os
import platform
import subprocess
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("check-node-runtime.sh").resolve()
HERE = {"Linux": "linux", "Darwin": "darwin"}.get(platform.system(), "")
NODE = '#!/bin/sh\n[ "$%s" = broken ] && exit 1\necho "$%s"\n'


@unittest.skipUnless(HERE, "the check names a platform only on Linux and macOS")
class CheckNodeRuntimeTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        bin = Path(directory.name, "bin")
        bin.mkdir()
        self.npm_node = Path(directory.name, "npm-node")
        stand_ins = {
            bin / "node": NODE % ("NODE_PLATFORM", "NODE_PLATFORM"),
            self.npm_node: NODE % ("NPM_NODE_PLATFORM", "NPM_NODE_PLATFORM"),
            bin / "npm": '#!/bin/sh\n[ "$1" = exec ] && echo "$NPM_NODE"\n',
        }
        for path, body in stand_ins.items():
            path.write_text(body, encoding="utf-8")
            path.chmod(0o755)
        self.environment = {
            **os.environ,
            "PATH": f"{bin}{os.pathsep}{os.environ['PATH']}",
            "NPM_NODE": str(self.npm_node),
        }

    def check(self, node=HERE, npm_node=HERE, **environment):
        return subprocess.run(
            ["bash", str(SCRIPT)],
            env={**self.environment, "NODE_PLATFORM": node, "NPM_NODE_PLATFORM": npm_node, **environment},
            capture_output=True,
            text=True,
            check=False,
        )

    def test_both_built_for_this_system_pass(self):
        ran = self.check()
        self.assertEqual(ran.returncode, 0, ran.stdout)
        self.assertIn(f"[ok]      node: ", ran.stdout)
        self.assertIn(f"[ok]      npm's Node: {self.npm_node} ({HERE})", ran.stdout)

    def test_a_node_from_windows_on_path_fails(self):
        ran = self.check(node="win32")
        self.assertEqual(ran.returncode, 1)
        self.assertIn(f"is built for win32, not {HERE}", ran.stdout)

    def test_an_npm_that_runs_a_windows_node_fails(self):
        # A Windows npm shim runs its sibling node.exe whatever node PATH finds first.
        ran = self.check(npm_node="win32")
        self.assertEqual(ran.returncode, 1)
        self.assertIn(f"[missing] npm's Node: {self.npm_node} is built for win32", ran.stdout)

    def test_an_npm_that_cannot_say_its_node_is_named(self):
        # What a Windows npm under WSL does: it cannot run in the Linux folder.
        ran = self.check(NPM_NODE="")
        self.assertEqual(ran.returncode, 1)
        self.assertIn(f"{self.environment['PATH'].split(os.pathsep)[0]}/npm cannot say which Node it runs", ran.stdout)

    def test_a_node_that_does_not_run_fails(self):
        for case in ({"node": "broken"}, {"npm_node": "broken"}, {"NPM_NODE": r"C:\Program Files\nodejs\node.exe"}):
            with self.subTest(**case):
                ran = self.check(**case)
                self.assertEqual(ran.returncode, 1)
                self.assertIn("does not run", ran.stdout)


if __name__ == "__main__":
    unittest.main()
