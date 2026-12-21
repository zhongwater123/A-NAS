"""Run the system-test outer CLI with synthetic product files and command stubs."""

import hashlib
import os
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("system-test.sh")
PRODUCT = "a-nas_1.0_amd64.deb"
PACKAGES = (
    PRODUCT, "a-nas-host_1.0_all.deb", "a-nas-console_1.0_all.deb",
    "a-nas-assistant-trial_1.0_all.deb", "a-nas-docker-policy_1.0_all.deb",
    "a-nas-hotspot-radio_1.0_amd64.deb",
)
FAKE = r"""
import json
import os
import sys
import time
from pathlib import Path

repo = Path(os.environ["FIXTURE_REPO"])
scenario = os.environ["FIXTURE_SCENARIO"]
build = repo / "build"
packages = build / "packages"
work = build / "system-test"
tool, *args = sys.argv[1:]
version = "1.0"


def put(path, data="fixture"):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(data)


if tool == "check":
    pass
elif tool == "content":
    if scenario == "competing":
        put(build / "competing-touched-content")
        raise SystemExit(41)
    if "--aesthetic-scorer-only" in args:
        put(work / "scorer" / "scorer_1_all.deb")
        print("scorer")
elif tool == "apt":
    if args[0] == "key":
        Path(args[1]).mkdir(parents=True)
    elif args[0] == "publish":
        # Record what the publisher was actually given, not the mutable source at test end.
        product = packages / "a-nas_1.0_amd64.deb"
        if scenario == "temporary-rebuild":
            put(product, "rebuilt")
        shipped = {Path(arg).name: Path(arg).read_text() for arg in args[4:]
                   if Path(arg).parent in (packages, work / "packages")}
        if scenario == "temporary-rebuild":
            put(product, "tested")
        put(build / "ingested.json", json.dumps(shipped))
elif tool == "fetch":
    pass
elif tool == "packages":
    out, version, _ = args
    for package, arch in (("a-nas", "amd64"), ("a-nas-host", "all"),
                          ("a-nas-docker-policy", "all"), ("a-nas-hotspot-radio", "amd64")):
        put(Path(out) / f"{package}_{version}_{arch}.deb")
elif tool == "dpkg-deb":
    if args[0] == "-f" and args[2:] == ["Installed-Size"]:
        print("" if scenario == "missing-size" and Path(args[1]) == work / "packages" / "a-nas_1.0_amd64.deb" else "1")
    elif args[0] == "--field":
        print(version)
    elif args[0] == "-x":
        model = Path(args[2]) / "opt/a-nas/models" / ("0" * 64)
        put(model / "model/head.pt")
        put(model / "licenses/Qwen3.5-4B-LICENSE.txt")
    elif args[0] == "--raw-extract":
        out = Path(args[2])
        for name in ("control", "preinst", "postinst", "prerm"):
            put(out / "DEBIAN" / name)
        put(out / "usr/sbin/a-nas-check")
        units = out / "usr/lib/systemd/system"
        for name in ("anas-phone-hotspot.service", "anas-videocut.service", "anas-videocut-planner.service",
                     "anas-photos-grants.socket", "anas-videocut-compute.socket",
                     "anas-videocut-assistant.socket", "anas-videocut-compute.service", "anas-workspace.service"):
            put(units / name)
        for name in ("anas-videocut.service", "anas-videocut-planner.service", "anas-workspace.service"):
            put(units / "multi-user.target.wants" / name)
        for name in ("anas-photos-grants.socket", "anas-videocut-compute.socket", "anas-videocut-assistant.socket"):
            put(units / "sockets.target.wants" / name)
        put(out / "usr/lib/a-nas/phone-hotspot")
        put(units / "anas-photos.service")
        # The VideoCut branch also unbinds the planning round there (system-test.sh).
        put(units / "anas-assistant-plan@.service")
    elif "--build" in args:
        put(Path(args[-1]))
    else:
        raise SystemExit(f"unexpected dpkg-deb action: {args}")
elif tool == "go":
    put(Path(args[args.index("-o") + 1]))
elif tool == "docker":
    if args[0] == "run" or args[0] == "rm":
        pass
    elif args[0] == "exec" and "is-system-running" in args:
        print("running")
    elif args[0] == "exec" and args[-1] == "--inside":
        product = packages / "a-nas_1.0_amd64.deb"
        if scenario == "held":
            put(build / "first-is-testing")
            deadline = time.monotonic() + 15
            while not (build / "finish-first").exists():
                if time.monotonic() >= deadline:
                    raise TimeoutError("finish-first")
                time.sleep(0.01)
        if scenario in {"replace", "same-bytes"}:
            staged = packages / ".rebuilt"
            put(staged, "rebuilt" if scenario == "replace" else product.read_text())
            staged.replace(product)
        elif scenario == "add":
            put(packages / "new_1.0_all.deb")
        elif scenario == "remove":
            (packages / "a-nas-console_1.0_all.deb").unlink()
        elif scenario == "test-failure":
            raise SystemExit(42)
    elif args[0] == "cp":
        put(build / "failure-log-copied")
    else:
        raise SystemExit(f"unexpected docker action: {args}")
else:
    raise SystemExit(f"unexpected fixture tool: {tool}")
"""


@unittest.skipUnless(sys.platform == "linux", "the outer system test uses Linux flock and GNU coreutils")
class SystemTestReceiptTests(unittest.TestCase):
    def run_case(self, scenario):
        with tempfile.TemporaryDirectory() as folder:
            repo = Path(folder)
            scripts = repo / "scripts"
            scripts.mkdir()
            shutil.copyfile(SCRIPT, scripts / SCRIPT.name)
            tools = repo / "tools"
            tools.mkdir()
            (repo / "fake.py").write_text(FAKE)
            for path, tool in (
                (scripts / "check-system-test-env.sh", "check"),
                (scripts / "build-content-packages.sh", "content"),
                (scripts / "apt-repository.sh", "apt"),
                (scripts / "build-packages.sh", "packages"),
                (scripts / "fetch-upstream-packages.sh", "fetch"),
                (tools / "dpkg-deb", "dpkg-deb"),
                (tools / "go", "go"),
                (tools / "docker", "docker"),
            ):
                path.write_text(f'#!/bin/bash\nexec {shlex.quote(sys.executable)} "{repo / "fake.py"}" {tool} "$@"\n')
                path.chmod(0o755)
            build = repo / "build"
            packages = build / "packages"
            packages.mkdir(parents=True)
            for package in PACKAGES:
                (packages / package).write_text("tested")
            for binary in ("anas-scoring", "anas-host-agent", "anas-container-agent"):
                executable = build / binary
                executable.touch(mode=0o755)
            models = repo / "deploy/models"
            models.mkdir(parents=True)
            (models / "qwen35-4b-aesthetic-scorer.json").write_text('{"sha256":"' + "0" * 64 + '"}')
            receipt = build / ".system-tested"
            receipt.write_text("an earlier receipt\n")
            if scenario in {"overlap", "overlap-rebuilt"}:
                self.run_overlapping(repo, scenario == "overlap-rebuilt")
                return
            result = subprocess.run(
                ["/bin/bash", str(scripts / SCRIPT.name)], capture_output=True, text=True, check=False, timeout=15,
                env={"PATH": f"{tools}:/usr/bin:/bin", "FIXTURE_REPO": str(repo), "FIXTURE_SCENARIO": scenario},
            )
            if scenario == "missing-size":
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertIn(f"{PRODUCT} has no usable Installed-Size", result.stderr)
                self.assertFalse((build / "ingested.json").exists())
                return
            self.assertTrue((build / "ingested.json").exists(), result.stderr)
            self.assertIn(f'"{PRODUCT}": "tested"', (build / "ingested.json").read_text(), result.stderr)
            self.assertFalse((build / "system-test").exists())
            if scenario in {"unchanged", "same-bytes", "temporary-rebuild"}:
                self.assertEqual(result.returncode, 0, result.stderr)
                expected = hashlib.sha256(b"tested").hexdigest()
                self.assertEqual(receipt.read_text(), "".join(f"{expected}  {p}\n" for p in sorted(PACKAGES)))
                self.assertFalse((build / "failure-log-copied").exists())
            else:
                self.assertFalse(receipt.exists(), result.stderr)
                self.assertEqual(result.returncode, 42 if scenario == "test-failure" else 1, result.stderr)
                self.assertTrue((build / "failure-log-copied").exists())
                if scenario != "test-failure":
                    self.assertIn("build/packages changed or could not be verified", result.stderr)

    def run_overlapping(self, repo, rebuilt):
        build = repo / "build"
        receipt = build / ".system-tested"
        lock = build / ".system-test.lock"
        product = build / "packages" / PRODUCT
        command = ["/bin/bash", str(repo / "scripts" / SCRIPT.name)]

        def env(scenario):
            return {"PATH": f"{repo / 'tools'}:/usr/bin:/bin", "FIXTURE_REPO": str(repo), "FIXTURE_SCENARIO": scenario}

        first = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env("held"))
        try:
            deadline = time.monotonic() + 10
            while not (build / "first-is-testing").exists():
                self.assertIsNone(first.poll(), "first run ended before reaching the fake tests")
                self.assertLess(time.monotonic(), deadline, "first run never reached the fake tests")
                time.sleep(0.01)
            if rebuilt:
                replacement = product.with_suffix(".rebuilt")
                replacement.write_text("not tested")
                replacement.replace(product)

            competing = subprocess.run(command, capture_output=True, text=True, timeout=10, env=env("competing"))
            self.assertEqual(competing.returncode, 2, competing.stderr)
            self.assertIn("another system test may already be running", competing.stderr)
            self.assertFalse((build / "competing-touched-content").exists())
            inode = lock.stat().st_ino
            self.assertFalse(receipt.exists())
            (build / "finish-first").touch()
            _, stderr = first.communicate(timeout=10)
            self.assertEqual(first.returncode, 1 if rebuilt else 0, stderr)
            self.assertEqual(lock.stat().st_ino, inode)
            if rebuilt:
                self.assertFalse(receipt.exists())
                self.assertIn("build/packages changed or could not be verified", stderr)
            else:
                self.assertIn(hashlib.sha256(b"tested").hexdigest(), receipt.read_text())

            # A later independent run can acquire the same inode and publish its own evidence.
            next_run = subprocess.run(command, capture_output=True, text=True, timeout=10, env=env("unchanged"))
            self.assertEqual(next_run.returncode, 0, next_run.stderr)
            self.assertEqual(lock.stat().st_ino, inode)
            expected = hashlib.sha256(product.read_bytes()).hexdigest()
            self.assertIn(f"{expected}  {PRODUCT}\n", receipt.read_text())
        finally:
            if first.poll() is None:
                (build / "finish-first").touch()
                try:
                    first.communicate(timeout=5)
                except subprocess.TimeoutExpired:
                    first.kill()
                    first.communicate(timeout=5)

    def test_overlapping_runner_fails_before_touching_shared_evidence(self):
        for scenario in ("overlap", "overlap-rebuilt"):
            with self.subTest(scenario=scenario):
                self.run_case(scenario)

    def test_rejects_a_new_package_without_installed_size_before_publish(self):
        self.run_case("missing-size")

    def test_stable_package_bytes_are_recorded(self):
        for scenario in ("unchanged", "same-bytes", "temporary-rebuild"):
            with self.subTest(scenario=scenario):
                self.run_case(scenario)

    def test_tested_package_inventory_must_not_drift(self):
        for scenario in ("replace", "add", "remove"):
            with self.subTest(scenario=scenario):
                self.run_case(scenario)

    def test_container_failure_still_invalidates_earlier_evidence(self):
        self.run_case("test-failure")
