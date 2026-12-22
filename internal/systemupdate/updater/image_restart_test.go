package updater

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestImageRestartRecordsUnexpectedProductAsFailed(t *testing.T) {
	for _, reverting := range []bool{false, true} {
		name := "install"
		if reverting {
			name = "revert"
		}
		t.Run(name, func(t *testing.T) {
			s, host := newImageService(t)
			pending := installBase(t, s, host, "owner")
			if reverting {
				host.boot("1003")
				boot := runImage(t, s, RequestBoot, "")
				if boot.Current != "1.0.3" || boot.Previous != "1.0.1" {
					t.Fatalf("install before revert = %+v", boot)
				}
				pending = runImage(t, s, RequestRevert, "owner")
			}
			if pending.Phase != PhaseRestartPending || pending.Reverting != reverting {
				t.Fatalf("before restart = %+v", pending)
			}
			host.boot(pending.Image.TargetBase)
			// The base booted, but its running product reports the wrong
			// sequence. A passing boot health check alone is not success.
			host.merge(pending.Image.Product)
			state := runImage(t, s, RequestBoot, "")
			want := "the base " + pending.Image.TargetBase + " started product " + pending.Image.Product + ", not " + pending.Image.TargetProduct
			assertImageRestartFailure(t, state, pending, want)
			wantPhase, wantCode := PhaseRolledBack, ProblemRollback
			if reverting {
				// A failed manual revert must not report an automatic rollback.
				wantPhase, wantCode = PhaseUpToDate, ProblemInstall
			}
			if state.Phase != wantPhase || state.Problem.Code != wantCode || state.Records[0].Problem.Code != wantCode {
				t.Fatalf("phase %s, problem %+v, record %+v; want %s and %s", state.Phase, state.Problem, state.Records[0], wantPhase, wantCode)
			}
		})
	}
}

func TestImageRevertDoesNotReportSuccessIfThePreviousBaseDidNotStart(t *testing.T) {
	s, host := newImageService(t)
	installBase(t, s, host, "owner")
	host.boot("1003")
	boot := runImage(t, s, RequestBoot, "")
	if boot.Current != "1.0.3" || boot.Previous != "1.0.1" {
		t.Fatalf("install before revert = %+v", boot)
	}
	pending := runImage(t, s, RequestRevert, "owner")
	if pending.Phase != PhaseRestartPending || !pending.Reverting {
		t.Fatalf("revert before restart = %+v", pending)
	}
	host.boot("1003")
	state := runImage(t, s, RequestBoot, "")
	assertImageRestartFailure(t, state, pending, "the base 1001 did not start")
	if state.Problem.Code != ProblemRollback || slices.Contains(state.Rejected, "1.0.3") {
		t.Fatalf("the still-running version was not successfully left: %+v", state)
	}
}

func assertImageRestartFailure(t *testing.T, state, pending State, detail string) {
	t.Helper()
	if state.Current != pending.Current || state.Phase == PhaseRestartPending || state.Reverting ||
		state.Target != "" || state.Problem == nil || !strings.Contains(state.Problem.Detail, detail) {
		t.Fatalf("restart result = %+v; expected failure (%s) without accepting %s", state, detail, pending.Target)
	}
	if len(state.Records) != len(pending.Records)+1 {
		t.Fatalf("records = %+v; expected one restart result", state.Records)
	}
	record := state.Records[0]
	if record.Kind != RecordFailed || record.Version != pending.Target || record.From != pending.From ||
		record.By != pending.By || record.Problem == nil || !strings.Contains(record.Problem.Detail, detail) {
		t.Fatalf("record = %+v; want failed %s from %s with the restart reason", record, pending.Target, pending.From)
	}
}

func TestImageBootFallbackChecksTheOriginalProductAndItsDatabases(t *testing.T) {
	for _, tc := range []struct {
		name                         string
		wrongProduct, restoreFails   bool
		restoredHealth               bool
		wantKind, wantCode           string
		wantChecks, wantRestoreCount int
	}{
		{name: "unexpected-product", wrongProduct: true, wantKind: RecordFailed, wantCode: ProblemRollback},
		{name: "restored-and-healthy", restoredHealth: true, wantKind: RecordRolledBack, wantCode: ProblemBoot, wantChecks: 2, wantRestoreCount: 1},
		{name: "restore-failed", restoreFails: true, wantKind: RecordFailed, wantCode: ProblemRollback, wantChecks: 1, wantRestoreCount: 1},
		{name: "restored-but-still-unhealthy", wantKind: RecordFailed, wantCode: ProblemRollback, wantChecks: 2, wantRestoreCount: 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, host := newImageService(t)
			pending := installBase(t, s, host, "owner")
			if pending.Phase != PhaseRestartPending || pending.BackupName != "" {
				t.Fatalf("before restart = %+v; want no recorded copy in this fixture", pending)
			}
			const backupName = "20261117T120000Z-1.0.1"
			backup := filepath.Join(s.Backups, backupName)
			writeFile(t, filepath.Join(backup, "system-disk", "control.db"), "synthetic copy")
			if err := os.Chtimes(backup, s.now(), s.now()); err != nil {
				t.Fatal(err)
			}

			// The fake boot loader went back to the original base.
			uki := filepath.Join(s.ESP, "EFI", "Linux")
			if err := os.Rename(filepath.Join(uki, "a-nas_1003+3-0.efi"), filepath.Join(uki, "a-nas_1003+0-3.efi")); err != nil {
				t.Fatal(err)
			}
			host.boot("1001")
			if tc.wrongProduct {
				host.merge("1003")
			} else {
				host.failing["1001"] = true
			}
			var restoreCalls []string
			checks := 0
			answers := map[string]answer{}
			if tc.restoreFails {
				answers["sh -c "] = answer{"database copy could not be restored", errExit}
			}
			// Commands always go to the fake host, even for the restore.
			s.Commands = answering{Commands: host, answers: answers, seen: func(line string) {
				if line == "health assess" {
					checks++
				}
				if strings.HasPrefix(line, "sh -c ") {
					restoreCalls = append(restoreCalls, line)
					if tc.restoredHealth {
						host.failing["1001"] = false
					}
				}
			}}
			state := runImage(t, s, RequestBoot, "")
			if state.Phase != PhaseRolledBack || state.Current != "1.0.1" || state.Target != "" ||
				state.Problem == nil || state.Problem.Code != tc.wantCode || !slices.Contains(state.Rejected, "1.0.3") {
				t.Fatalf("state = %+v; want the fallback recorded with %s", state, tc.wantCode)
			}
			if len(state.Records) != len(pending.Records)+1 {
				t.Fatalf("records = %+v; expected one result", state.Records)
			}
			record := state.Records[0]
			if record.Kind != tc.wantKind || record.Version != "1.0.3" || record.From != "1.0.1" || record.By != "owner" ||
				record.Problem == nil || record.Problem.Code != tc.wantCode || !strings.Contains(record.Problem.Detail, "systemd-boot went back to 1001") {
				t.Fatalf("record = %+v; want %s with the boot failure reason", record, tc.wantKind)
			}
			if tc.wrongProduct && !strings.Contains(record.Problem.Detail, "the base started product 1003") {
				t.Fatalf("wrong product missing from reason: %+v", record.Problem)
			}
			if !tc.wrongProduct && tc.wantKind == RecordFailed && !strings.Contains(record.Problem.Detail, "anas-api.service") {
				t.Fatalf("previous product's check missing from reason: %+v", record.Problem)
			}
			if checks != tc.wantChecks || len(restoreCalls) != tc.wantRestoreCount {
				t.Fatalf("checks=%d, restore calls=%d; want %d and %d", checks, len(restoreCalls), tc.wantChecks, tc.wantRestoreCount)
			}
			for _, call := range restoreCalls {
				if !strings.HasSuffix(call, " restore "+backupName) {
					t.Fatalf("restore did not use the original version's copy: %q", call)
				}
			}
		})
	}
}

func TestImageRevertDoesNotRetireAnotherBaseWithTheSamePrefix(t *testing.T) {
	s, host := newImageService(t)
	installBase(t, s, host, "owner")
	host.boot("1003")
	if state := runImage(t, s, RequestBoot, ""); state.Current != "1.0.3" || state.Image.PreviousBase != "1001" {
		t.Fatalf("installed image = %+v", state)
	}
	uki := filepath.Join(s.ESP, "EFI", "Linux")
	other := filepath.Join(uki, "a-nas_10030+2-1.efi")
	writeFile(t, other, "other base")
	if err := os.Remove(filepath.Join(uki, "a-nas_1003+3-0.efi")); err != nil {
		t.Fatal(err)
	}
	host.calls = nil

	state := runImage(t, s, RequestRevert, "owner")
	if state.Phase == PhaseRestartPending || state.Current != "1.0.3" || state.Reverting ||
		state.Problem == nil || state.Problem.Code != ProblemRollback || !strings.Contains(state.Problem.Detail, "no UKI of the base 1003") {
		t.Fatalf("revert without the running base's UKI = %+v", state)
	}
	if got, err := os.ReadFile(other); err != nil || string(got) != "other base" || host.ran("systemctl reboot") {
		t.Fatalf("unrelated base changed or a restart was requested: file %q, %v, calls %v", got, err, host.calls)
	}
}

func TestImageRebootKeepsOnlyCurrentAndRollbackProductLinks(t *testing.T) {
	s, host := newImageService(t)
	installBase(t, s, host, "owner")
	host.boot("1003")
	if first := runImage(t, s, RequestBoot, ""); first.Current != "1.0.3" || first.Previous != "1.0.1" {
		t.Fatalf("first installed image = %+v", first)
	}

	previousContent := filepath.Join(s.Extensions, contentFile("model", "1001"))
	before, err := os.ReadFile(previousContent)
	if err != nil {
		t.Fatal(err)
	}

	host.versions["1005"] = "1.0.5"
	publish(t, s.Staging, "1005", "1.0.5", "1005", map[string]string{"model": "1005"})
	runImage(t, s, RequestCheck, "owner")
	if pending := runImage(t, s, RequestInstall, "owner"); pending.Phase != PhaseRestartPending || pending.Current != "1.0.3" {
		t.Fatalf("second install before reboot = %+v", pending)
	}
	host.boot("1005")
	host.checking = true
	if checking := runImage(t, s, RequestBoot, ""); checking.Phase != PhaseRestartPending || checking.Current != "1.0.3" {
		t.Fatalf("second install before boot health check completes = %+v", checking)
	}
	host.checking = false
	state := runImage(t, s, RequestBoot, "")
	if state.Phase != PhaseUpToDate || state.Current != "1.0.5" || state.Previous != "1.0.3" ||
		state.Image.Base != "1005" || state.Image.PreviousBase != "1003" {
		t.Fatalf("second installed image = %+v, image = %+v", state, state.Image)
	}

	for _, base := range []string{"1005", "1003"} {
		from := filepath.Join(s.Products, base)
		if got := linked(t, from); got != productFile(base) {
			t.Fatalf("base %s links to %s", base, got)
		}
		if got, err := os.ReadFile(from); err != nil || string(got) != "product "+base {
			t.Fatalf("base %s link contents = %q, %v", base, got, err)
		}
	}
	// Lstat matters: a link to a removed product would be dangling, not gone.
	if _, err := os.Lstat(filepath.Join(s.Products, "1001")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("obsolete base link was not removed: %v", err)
	}
	if _, err := os.Stat(filepath.Join(s.Sysext, productFile("1001"))); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("obsolete product was not removed: %v", err)
	}
	if got, err := os.ReadFile(previousContent); err != nil || !bytes.Equal(got, before) {
		t.Fatalf("content shared by the previous release was not retained: %q, %v", got, err)
	}

	if reverting := runImage(t, s, RequestRevert, "owner"); reverting.Phase != PhaseRestartPending || reverting.Target != "1.0.3" {
		t.Fatalf("manual rollback did not select the retained release: %+v", reverting)
	}
	host.boot("1003")
	if reverted := runImage(t, s, RequestBoot, ""); reverted.Current != "1.0.3" || reverted.Image.Product != "1003" ||
		len(reverted.Records) == 0 || reverted.Records[0].Kind != RecordReverted {
		t.Fatalf("retained release did not boot after rollback: %+v", reverted)
	}
}
