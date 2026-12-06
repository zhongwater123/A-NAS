"""What scripts/undeployed.sh lists: the 已部署 line counts as origin/main has it, whatever the work tree or REF."""

import tempfile
import unittest
from pathlib import Path

from gitrepo import Repository

SCRIPT = Path(__file__).with_name("undeployed.sh")
CURRENT = "docs/status/CURRENT.md"


class UndeployedTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        directory = tempfile.TemporaryDirectory()
        cls.addClassCleanup(directory.cleanup)
        cls.repository = Repository(directory.name)
        git = cls.repository.git
        cls.repository.commit("first")
        cls.first = cls.short("HEAD")
        cls.repository.put({CURRENT: f"- 已部署：`{cls.first}`\n"})
        cls.repository.commit("deployed")
        cls.deployed = cls.short("HEAD")
        git("switch", "--quiet", "--create", "feature")
        cls.repository.commit("feature")
        git("switch", "--quiet", "main")
        git("merge", "--quiet", "--no-ff", "--message=Merge pull request #7 from owner/feature", "--message=Feature title", "feature")
        cls.repository.put({CURRENT: f"- 已部署：`{cls.deployed}`\n"})
        cls.repository.commit("record the deployment")
        git("update-ref", "refs/remotes/origin/main", "HEAD")
        # An older work tree: its own CURRENT.md names the deployment before.
        git("checkout", "--quiet", "--detach", cls.deployed)

    @classmethod
    def short(cls, revision):
        return cls.repository.git("rev-parse", "--short=12", revision).strip()

    def assert_lists(self, ran, ref, *merges):
        self.assertEqual(ran.returncode, 0, ran.stderr)
        date = self.repository.git("log", "-1", "--format=%cs", ref).strip()
        header = f"已部署 `{self.deployed}` 之后合入 {ref}（`{self.short(ref)}`，{date}）的 PR：{len(merges)} 个"
        self.assertEqual(ran.stdout, "\n".join([header, "", *merges, ""]))

    def test_an_older_work_tree_lists_the_merges_after_mains_deployment(self):
        self.assert_lists(self.repository.run(SCRIPT), "origin/main", "- #7 Feature title")

    def test_a_ref_older_than_the_deployment_lists_none(self):
        self.assert_lists(self.repository.run(SCRIPT, self.first), self.first)

    def test_a_deployment_in_another_history_is_an_error(self):
        other = self.repository.git("commit-tree", "HEAD^{tree}", "-m", "other history").strip()
        ran = self.repository.run(SCRIPT, other)
        self.assertEqual(ran.returncode, 1)
        self.assertEqual(ran.stdout, "")
        self.assertIn(f"the deployed commit {self.deployed} shares no history with {other}", ran.stderr)

    def test_an_unknown_ref_is_named(self):
        ran = self.repository.run(SCRIPT, "origin/missing")
        self.assertEqual(ran.returncode, 1)
        self.assertIn("undeployed: origin/missing is not a commit in this clone", ran.stderr)


if __name__ == "__main__":
    unittest.main()
