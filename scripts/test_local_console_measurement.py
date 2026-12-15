"""Read the real measurement script against an isolated, synthetic kernel tree."""

import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).with_name("measure-local-console-cpu.sh")
CONSOLE = "/user.slice/user-1001.slice/session-c5.scope"
OTHER = "/user.slice/user-1002.slice/session-other.scope"
SHIM = r"""
import os
from pathlib import Path
import shutil
import sys

root = Path(os.environ["FIXTURE_ROOT"])
name = Path(sys.argv[0]).name
args = sys.argv[1:]
proc = root / "proc"
if name == "sleep":
    assert args == ["10"], args
    shutil.rmtree(proc)
    shutil.copytree(root / "next" / "proc", proc)
    shutil.rmtree(root / "cgroup")
    shutil.copytree(root / "next" / "cgroup", root / "cgroup")
    (root / "advanced").touch()
elif name == "getconf":
    assert args == ["CLK_TCK"], args
    print(100)
elif name == "date":
    if args == ["+%s.%N"]:
        if (root / "advanced").exists():
            print("3710.000000000" if os.environ["MODE"] == "wall_jump" else "110.000000000")
        else:
            print("100.000000000")
    else:
        assert args == ["--iso-8601=seconds"], args
        print("2026-12-12T18:30:00+00:00")
elif name == "pgrep":
    known = {
        ("-o", "-x", "cage"): (10,),
        ("-u", "a-nas-kiosk", "-o", "-x", "cage"): (100,),
        ("-f", "^/usr/lib/chromium/chromium --type=gpu-process"): (11, 101),
        ("-f", "^/usr/lib/chromium/chromium"): (11, 21, 101, 102, 103, 104, 105),
    }
    pids = [pid for pid in known[tuple(args)] if (proc / str(pid)).is_dir()]
    if not pids:
        raise SystemExit(1)
    print(*pids, sep="\n")
else:
    raise AssertionError(name)
"""


class ConsoleMeasurementTest(unittest.TestCase):
    def process(self, directory, pid, scope, kind, *, uid_start, ticks, label, video=None, driver=None):
        path = directory / "proc" / str(pid)
        task = path / "task" / str(pid)
        task.mkdir(parents=True)
        (path / "cgroup").write_text(f"0::{scope}\n", encoding="utf-8")
        command = (b"cage\0" if kind == "cage" else
                   b"/usr/lib/chromium/chromium\0--type=" + kind.encode() + b"\0")
        (path / "cmdline").write_bytes(command)
        (path / "comm").write_text("cage\n" if kind == "cage" else "chromium\n", encoding="utf-8")
        fields = ["S", *(["0"] * 24)]
        fields[11], fields[12], fields[19] = str(ticks), "0", str(uid_start)
        stat = f"{pid} ({label}) " + " ".join(fields) + "\n"
        (task / "stat").write_text(stat, encoding="utf-8")
        (path / "stat").write_text(stat, encoding="utf-8")
        (task / "comm").write_text(f"{label}\n", encoding="utf-8")
        if video is not None:
            (path / "fdinfo").mkdir()
            for descriptor in ("3", "4"):
                (path / "fdinfo" / descriptor).write_text(
                    f"drm-client-id: {pid}\ndrm-engine-video: {video} ns\n", encoding="utf-8",
                )
        if driver:
            (path / "maps").write_text(f"some /drivers/{driver}\n", encoding="utf-8")

    def fixture(self, directory, *, next_sample=False, mode="normal"):
        t = int(next_sample)
        values = {
            CONSOLE: 1_000_000 + t * 2_000_000,
            CONSOLE.rsplit("/", 1)[0]: 3_000_000 + t * 5_000_000,
            OTHER: 2_000_000 + t * 50_000_000,
            OTHER.rsplit("/", 1)[0]: 3_000_000 + t * 90_000_000,
        }
        if next_sample and mode == "counter_reset":
            values[CONSOLE] = 1
        if next_sample and mode == "slice_reset":
            values[CONSOLE.rsplit("/", 1)[0]] = 1
        for scope, count in values.items():
            path = directory / "cgroup" / scope.lstrip("/")
            path.mkdir(parents=True, exist_ok=True)
            if not (next_sample and mode == "missing_counter" and scope == CONSOLE):
                (path / "cpu.stat").write_text(f"usage_usec {count}\n", encoding="utf-8")
        cases = [
            (10, OTHER, "cage", 200, 20 + t * 20, "ForeignCage", None, None),
            (11, OTHER, "gpu-process", 210, 20 + t * 150, "ForeignGPU",
             100_000_000 + t * 2_000_000_000, "foreign_drv_video.so"),
            (21, OTHER, "renderer", 220, 20 + t * 250, "ForeignRenderer", None, None),
        ]
        if mode != "no_console":
            cage_scope = OTHER if mode == "moved" and t else CONSOLE
            if mode == "not_logind":
                cage_scope = "/system.slice/kiosk.service"
            cases.extend([
                (100, cage_scope, "cage", 301 if mode == "restarted" and t else 300,
                 20 + t * 5, "KioskCage", None, None),
                (101, CONSOLE + "/chromium.scope", "gpu-process", 310, 20 + t * 20, "KioskGPU",
                 None if mode == "unreadable" else 100_000_000 + 200_000_000 * t,
                 None if mode == "unreadable" else "kiosk_drv_video.so"),
                (102, CONSOLE, "renderer", 320, 20 + t * 30, "KioskRenderer", None, None),
                (103, CONSOLE, "renderer", 330 + t, 20 + t * 800, "ReusedTID", None, None),
                (105 if t else 104, CONSOLE, "renderer", 340, 500, "OneSampleOnly", None, None),
            ])
        uptime = 99 if mode == "clock_reset" else 110
        (directory / "proc").mkdir(exist_ok=True)
        if not (next_sample and mode == "missing_time"):
            (directory / "proc/uptime").write_text(f"{uptime if next_sample else 100}.00 1.00\n")
        for pid, scope, kind, stamp, ticks, label, video, driver in cases:
            self.process(directory, pid, scope, kind, uid_start=stamp, ticks=ticks,
                         label=label, video=video, driver=driver)

    def measure(self, mode="normal"):
        with tempfile.TemporaryDirectory() as store:
            root = Path(store)
            self.fixture(root, mode=mode)
            self.fixture(root / "next", next_sample=True, mode=mode)
            source = SCRIPT.read_text(encoding="utf-8")
            private_script = root / "measure.sh"
            # Both absolute kernel roots lead only into this fixture.
            private_script.write_text(
                source.replace("/proc/", str(root / "proc") + "/")
                .replace("/sys/fs/cgroup", str(root / "cgroup")), encoding="utf-8",
            )
            commands = root / "commands"
            commands.mkdir()
            shim = commands / "shim"
            shim.write_text(f"#!{sys.executable}\n{SHIM}", encoding="utf-8")
            shim.chmod(0o755)
            for name in ("pgrep", "getconf", "sleep", "date"):
                (commands / name).symlink_to(shim)
            return subprocess.run(
                ["bash", str(private_script), "10"],
                env={**os.environ, "PATH": f"{commands}{os.pathsep}{os.environ['PATH']}",
                     "FIXTURE_ROOT": str(root), "MODE": mode},
                cwd=root, check=False, text=True, capture_output=True, timeout=10,
            )

    def test_other_browser_is_not_the_kiosk_and_reused_threads_are_not_paired(self):
        result = self.measure()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("kiosk account: a-nas-kiosk", result.stdout)
        self.assertIn("session scope: 0.200 cores", result.stdout)
        self.assertIn("user slice:    0.500 cores", result.stdout)
        self.assertRegex(result.stdout, r"GPU video:\s+2\.0% busy")
        self.assertIn("kiosk_drv_video.so", result.stdout)
        self.assertIn("KioskRenderer", result.stdout)
        self.assertNotIn("Foreign", result.stdout)
        self.assertNotIn("ReusedTID", result.stdout)
        self.assertNotIn("OneSampleOnly", result.stdout)

    def test_wall_clock_correction_does_not_dilute_cpu_rates(self):
        result = self.measure("wall_jump")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("session scope: 0.200 cores", result.stdout)

    def test_a_foreign_readable_gpu_cannot_fill_unavailable_kiosk_counters(self):
        result = self.measure("unreadable")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("GPU engines:   unreadable", result.stdout)
        self.assertIn("VA-API driver: unreadable", result.stdout)
        self.assertNotIn("foreign_drv_video.so", result.stdout)

    def test_replaced_kiosk_does_not_publish_a_measurement(self):
        for mode in ("restarted", "moved"):
            with self.subTest(mode=mode):
                result = self.measure(mode)
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertIn("no measurement reported", result.stderr)
                self.assertEqual(result.stdout, "")

    def test_reports_no_result_when_cpu_or_time_counters_are_not_comparable(self):
        for mode, reason in (
            ("counter_reset", "CPU counter decreased"),
            ("slice_reset", "CPU counter decreased"),
            ("clock_reset", "elapsed time could not be measured"),
            ("missing_time", "elapsed time could not be measured"),
            ("missing_counter", "cannot read the final session"),
            ("not_logind", "cannot identify the local console's logind session"),
        ):
            with self.subTest(mode=mode):
                result = self.measure(mode)
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertIn("no measurement reported", result.stderr)
                self.assertIn(reason, result.stderr)
                self.assertEqual(result.stdout, "")

    def test_failed_kiosk_lookup_does_not_fall_back_to_another_account(self):
        result = self.measure("no_console")
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn("a-nas-kiosk) is not running", result.stderr)
        self.assertEqual(result.stdout, "")


if __name__ == "__main__":
    unittest.main()
