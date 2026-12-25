"""Planner selection with ordinary markers and a model-free claim boundary."""

import errno
import importlib.util
import json
import os
import tempfile
import unittest
from contextlib import ExitStack
from datetime import UTC, datetime
from pathlib import Path
from unittest.mock import ANY, AsyncMock, Mock, patch

SOURCE = Path(__file__).resolve().parents[1] / "assistant" / "videocut-planner.py"
SPEC = importlib.util.spec_from_file_location("videocut_planner_selection", SOURCE)
planner = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(planner)

CLAIM = json.loads((Path(__file__).parent / "fixtures" / "videocut-no-work.json").read_text(encoding="utf-8"))
NO_WORK = CLAIM["status"], CLAIM["body"]
ROUND = "round:" + "C" * 26
CLAIMED = {"roundId": ROUND, "template": "plan-recut"}
TEXTS = {"user": "synthetic prompt"}


class PlannerSelectionTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.now = datetime(2026, 12, 1, tzinfo=UTC).timestamp()
        self.markers = self.root / "markers"
        self.markers.mkdir()
        self.tokens = self.root / "tokens"
        self.tokens.mkdir()
        for age, account in enumerate(("cara", "bob", "alice"), 1):
            marker = self.markers / account
            marker.touch()
            os.utime(marker, times=(self.now - age, self.now - age))
            (self.tokens / f"{account}.env").touch()
        self.claim = Mock()
        self.converse = AsyncMock()
        self.issued = datetime.fromtimestamp(self.now - 30, UTC).isoformat()
        scope = self.enterContext(ExitStack())
        scope.enter_context(patch.multiple(
            planner, MARKERS=str(self.markers), TOKENS=str(self.tokens), STATE=str(self.root / "state.json"),
            plan_grant=lambda *_: (self.issued, 5), active_account=lambda _: True, say=lambda _: None,
            videocut=self.claim, checked=lambda _: (TEXTS, "synthetic title"), converse=self.converse,
        ))

    def assert_conversed(self, account):
        """One conversation, the member's, with the claim's texts."""
        self.converse.assert_awaited_once_with(account, f"{account}|{self.issued}", CLAIMED, ANY, "synthetic title")
        messages = self.converse.await_args.args[3]
        self.assertEqual((messages.claim, messages.texts), (CLAIMED, TEXTS))

    def accounts_claimed(self):
        for call in self.claim.call_args_list:
            self.assertEqual(call.args[1], "/v1/rounds/claim")
        return [call.args[0] for call in self.claim.call_args_list]

    def test_no_work_on_the_earliest_marker_does_not_delay_the_next_member(self):
        self.claim.side_effect = [NO_WORK, (200, CLAIMED)]
        planner.Planner().cycle(self.now)
        self.assertEqual(self.accounts_claimed(), ["alice", "bob"])
        self.assert_conversed("bob")

    def test_skip_a_grant_that_expired_while_another_member_was_checked(self):
        clock = Mock(monotonic=Mock(return_value=10))

        def claim(account, _):
            if account == "alice":
                clock.monotonic.return_value = 13
                return NO_WORK
            return 200, CLAIMED

        def grant(account, now):
            if account == "bob" and now > self.now + 2:
                return None
            return self.issued, 5

        self.claim.side_effect = claim
        with patch.multiple(planner, plan_grant=grant, time=clock):
            planner.Planner().cycle(self.now)
        self.assertEqual(self.accounts_claimed(), ["alice", "cara"])

    def test_vanished_marker_does_not_hide_a_ready_member(self):
        real_scandir = os.scandir

        class VanishingEntry:
            def __init__(self, entry):
                self.name, self.path = entry.name, Path(entry.path)

            def is_file(self, **_):
                return True  # It was still a regular file when the existing scanner saw it.

            def stat(self, **options):
                self.path.unlink()
                return os.stat(self.path, **options)

        class Scan(list):
            def __enter__(self):
                return self

            def __exit__(self, *_):
                return False

        with real_scandir(self.markers) as entries:
            snapshot = Scan(VanishingEntry(entry) if entry.name == "alice" else entry for entry in entries)
        self.claim.return_value = (200, CLAIMED)
        with patch.object(planner.os, "scandir", return_value=snapshot):
            planner.Planner().cycle(self.now)
        self.assertEqual(self.accounts_claimed(), ["bob"])
        self.assert_conversed("bob")

    def test_missing_marker_folder_differs_from_a_scan_io_error(self):
        self.markers.rename(self.root / "unused")
        planner.Planner().cycle(self.now)
        self.assertEqual(self.accounts_claimed(), [])
        with (
            patch.object(planner.os, "scandir", side_effect=OSError(errno.EIO, "synthetic marker scan failure")),
            self.assertRaises(OSError) as problem,
        ):
            planner.Planner().cycle(self.now)
        self.assertEqual(problem.exception.errno, errno.EIO)
        self.assertEqual(self.accounts_claimed(), [])
        self.converse.assert_not_awaited()

    def test_uncertain_claim_does_not_try_another_member_in_the_same_cycle(self):
        cases = ((409, {"error": {"code": "round_over"}}), (409, {}), (409, {"error": "invalid"}),
                 (500, {"error": {"code": "internal"}}), (200, {"roundId": "invalid"}))
        for response in cases:
            with self.subTest(response=response):
                self.claim.reset_mock()
                self.claim.return_value = response
                planner.Planner().cycle(self.now)
                self.assertEqual(self.accounts_claimed(), ["alice"])
                self.converse.assert_not_awaited()

    def test_outage_after_a_definite_no_work_reply_preserves_global_backoff(self):
        self.claim.side_effect = [NO_WORK, planner.Unreachable("synthetic outage")]
        cycle = planner.Planner()
        cycle.cycle(self.now)
        self.assertEqual(self.accounts_claimed(), ["alice", "bob"])
        self.assertEqual((cycle.waits, cycle.since, cycle.until), (1, self.now, self.now + planner.VIDEOCUT_WAITS[0]))
        cycle.cycle(self.now + 1)
        self.assertEqual(self.accounts_claimed(), ["alice", "bob"])
        self.converse.assert_not_awaited()

        self.claim.side_effect = [NO_WORK, planner.Unreachable("still down")]
        retry = cycle.until
        cycle.cycle(retry)
        self.assertEqual(self.accounts_claimed(), ["alice", "bob"] * 2)
        self.assertEqual(cycle.until, retry + planner.VIDEOCUT_WAITS[1])

        self.claim.side_effect = [NO_WORK] * 3
        cycle.cycle(cycle.until)
        self.assertEqual(cycle.waits, 0)
