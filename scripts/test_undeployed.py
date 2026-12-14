"""What scripts/undeployed.sh lists: the 已部署 line counts as origin/main has it, whatever the work tree or REF."""

import os
import subprocess
import tempfile
import unittest
from pathlib import Path

from gitrepo import BASH, GIT, Repository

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

    def merge(self, tip, message):
        # Construct a merge with no checkout and pass even a long body on stdin.
        return subprocess.run(
            [GIT, "commit-tree", "HEAD^{tree}", "-p", tip, "-p", self.first],
            cwd=self.repository.path, env=self.repository.environment,
            input=message, text=True, check=True, capture_output=True,
        ).stdout.strip()

    def test_a_long_body_does_not_cut_off_the_merge_list(self):
        merge = self.merge(
            "origin/main", "Merge pull request #8 from owner/large\n\nLong PR title\n\n" + "more detail\n" * 24000,
        )
        self.assert_lists(self.repository.run(SCRIPT, merge), merge, "- #8 Long PR title", "- #7 Feature title")

    def run_without_temp_writes(self, tip):
        # Bash may fall back from TMPDIR to another directory. The limit
        # models a filesystem that cannot accept any here-document data even
        # there, without changing host permissions or mounts.
        env = {**self.repository.environment, "TMPDIR": str(self.repository.path / "missing-tmp")}
        return subprocess.run(
            [BASH, "-c", 'trap "" XFSZ; ulimit -f 0 || exit; exec "$@"', "without-temp-writes", BASH, str(SCRIPT), tip],
            cwd=self.repository.path, env=env, text=True, check=False, capture_output=True,
        )

    @unittest.skipUnless(os.name == "posix", "requires Bash's file-size limit")
    def test_long_body_does_not_need_a_writable_temp_directory(self):
        merge = self.merge(
            "origin/main", "Merge pull request #8 from owner/large\n\n  尚未部署：12% \\ title\n\n" + "more detail\n" * 40000,
        )
        ran = self.run_without_temp_writes(merge)
        self.assert_lists(ran, merge, r"- #8   尚未部署：12% \ title", "- #7 Feature title")
        self.assertEqual(ran.stderr, "")

    @unittest.skipUnless(os.name == "posix", "requires Bash's file-size limit")
    def test_long_report_counts_every_row_without_temp_writes(self):
        tip = "origin/main"
        rows = ["- #7 Feature title"]
        # Exceed 64 KiB with few Git processes, even on a slow filesystem.
        for number in range(100, 108):
            title = f"Review {number}: " + "ordinary change notes " * 400
            tip = self.merge(tip, f"Merge pull request #{number} from owner/review\n\n{title}\n")
            rows.append(f"- #{number} {title}")
        ran = self.run_without_temp_writes(tip)
        self.assert_lists(ran, tip, *reversed(rows))
        self.assertEqual(ran.stderr, "")

    def test_count_error_cannot_print_a_partial_report(self):
        with tempfile.TemporaryDirectory() as directory:
            shim = Path(directory) / "grep"
            shim.write_text("#!/bin/sh\nprintf '1\\n'\nexit 67\n", encoding="utf-8")
            shim.chmod(0o755)
            env = self.repository.environment
            ran = self.repository.run(SCRIPT, environment={**env, "PATH": directory + os.pathsep + env["PATH"]})
        self.assertEqual(ran.returncode, 67)
        self.assertEqual(ran.stdout, "")

    def test_one_history_walk_keeps_merge_titles_and_fallbacks_in_order(self):
        plain = self.merge("origin/main", "Manual merge 中文\n\nNot a PR title")
        empty = self.merge(plain, "Merge pull request #9 from owner/empty")
        title = r"  不折叠的标题：12% \ & * |  end"
        titled = self.merge(empty, f"Merge pull request #10 from owner/child\n\n\n{title}\nsecond line\n")
        self.assert_lists(
            self.repository.run(SCRIPT, titled), titled,
            f"- #10 {title}", "- #9 Merge pull request #9 from owner/empty",
            f"- {self.short(plain)} Manual merge 中文", "- #7 Feature title",
        )

    def test_a_failed_walk_cannot_print_a_partial_report(self):
        # The Git process can fail after it has already written some merges.
        with tempfile.TemporaryDirectory() as directory:
            shim = Path(directory) / "git"
            shim.write_text(
                """#!/bin/sh
if [ "$TRUNCATE" = yes ] && [ "$2" = --merges ]; then
    printf 'abc\\000first\\000body\\000def\\000second\\000partial'
    exit 0
fi
"$REAL_GIT" "$@" || exit $?
for arg do
    if [ "$arg" = --merges ]; then exit 67; fi
done
exit 0
""",
                encoding="utf-8",
            )
            shim.chmod(0o755)
            env = self.repository.environment
            env = {**env, "PATH": directory + os.pathsep + env["PATH"], "REAL_GIT": GIT}
            ran = self.repository.run(SCRIPT, environment={**env, "TRUNCATE": "no"})
            truncated = self.repository.run(SCRIPT, environment={**env, "TRUNCATE": "yes"})
        self.assertNotEqual(truncated.returncode, 0)
        self.assertEqual(truncated.stdout, "")
        self.assertEqual(ran.returncode, 67)
        self.assertEqual(ran.stdout, "")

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
