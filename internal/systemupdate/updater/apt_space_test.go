package updater

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"testing"
)

const modelForCapacityProbe = "a-nas-model-space-fixture"

type aptCapacityHost struct {
	*fakeHost
	simulations [][]string
}

func (h *aptCapacityHost) Run(ctx context.Context, name string, args ...string) ([]byte, error) {
	if name == "apt-get" && slices.Contains(args, "--simulate") {
		h.simulations = append(h.simulations, slices.Clone(args))
		return []byte("Inst " + modelForCapacityProbe + " (1 test [all])\nConf " + modelForCapacityProbe + " (1 test [all])\n"), nil
	}
	if name == "apt-cache" && args[0] == "--no-all-versions" && args[1] == "show" && args[2] == modelForCapacityProbe+":all=1" {
		return []byte("Package: " + modelForCapacityProbe + "\nVersion: 1\nArchitecture: all\nInstalled-Size: 12800\n"), nil
	}
	return h.fakeHost.Run(ctx, name, args...)
}

func (h *aptCapacityHost) Output(ctx context.Context, name string, args ...string) ([]byte, error) {
	return h.Run(ctx, name, args...)
}

func TestAptCapacityCountsUnpackedModelBeforeDownloadAndInstall(t *testing.T) {
	const modelBytes = 12800 * 1024
	const archiveBytes = 45_000_000
	cases := []struct {
		name, request string
		phase         Phase
		uris          string
		archive       int64
		wantReinstall bool
	}{
		{"remote download", RequestDownload, PhaseAvailable, networkPackage, archiveBytes, false},
		{"local model install with no network download", RequestInstall, PhaseReady, "", 0, true},
		{"install may need an evicted archive again", RequestInstall, PhaseReady, networkPackage, archiveBytes, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			host := &aptCapacityHost{fakeHost: newFakeHost()}
			service, _ := newService(t, host.fakeHost)
			service.Commands = host
			state := State{Phase: tc.phase, Candidate: "2", Current: "1"}
			if err := service.Store.Save(state); err != nil {
				t.Fatal(err)
			}
			host.uris = tc.uris
			free := int64(spaceMargin + tc.archive + modelBytes - 1)
			service.FreeBytes = func(path string) (int64, error) {
				if path != "/" {
					return 0, fmt.Errorf("unexpected free-byte probe at %s", path)
				}
				return free, nil
			}
			didDownload, didInstall := false, false
			host.onDownload = func() { didDownload = true }
			host.onInstall = func(string) { didInstall = true }

			after := run(t, service, tc.request)
			if after.Phase != tc.phase || after.Candidate != "2" || after.Current != "1" || after.Target != "" ||
				after.Problem == nil || after.Problem.Code != ProblemDiskSpace || after.Problem.Detail != strconv.Itoa(1) ||
				didDownload || didInstall || len(after.Records) != 0 || len(after.Rejected) != 0 {
				t.Fatalf("without room: state = %+v, problem = %+v; download=%v install=%v; want held for exactly 1 byte",
					after, after.Problem, didDownload, didInstall)
			}
			if len(host.simulations) != 1 || slices.Contains(host.simulations[0], "--reinstall") != tc.wantReinstall {
				t.Fatalf("wrong simulation flags for actual action: %q", host.simulations)
			}

			free++
			after = run(t, service, tc.request)
			if after.Problem != nil || didDownload != (tc.request == RequestDownload) ||
				didInstall != (tc.request == RequestInstall) {
				t.Fatalf("with enough room: state = %+v, problem = %+v; download=%v install=%v; want action",
					after, after.Problem, didDownload, didInstall)
			}
		})
	}
}

const legacyForCapacityProbe = "a-nas-legacy-space-fixture"

type aptMixedCapacityHost struct {
	*fakeHost
	modelKiB        int64
	legacyKnown     bool
	simulations     [][]string
	metadataQueries [][]string
}

func (h *aptMixedCapacityHost) Run(ctx context.Context, name string, args ...string) ([]byte, error) {
	if name == "apt-get" && slices.Contains(args, "--simulate") {
		h.simulations = append(h.simulations, slices.Clone(args))
		return []byte("Inst " + legacyForCapacityProbe + " (1 test [all])\nInst " + modelForCapacityProbe + " (1 test [all])\n"), nil
	}
	if name == "apt-cache" && args[0] == "--no-all-versions" && args[1] == "show" {
		h.metadataQueries = append(h.metadataQueries, slices.Clone(args[2:]))
		var records []string
		for _, key := range args[2:] {
			switch key {
			case legacyForCapacityProbe + ":all=1":
				control := "Package: " + legacyForCapacityProbe + "\nVersion: 1\nArchitecture: all\n"
				if h.legacyKnown {
					control += "Installed-Size: 1\n"
				}
				records = append(records, control)
			case modelForCapacityProbe + ":all=1":
				records = append(records, fmt.Sprintf("Package: %s\nVersion: 1\nArchitecture: all\nInstalled-Size:\t%d\n", modelForCapacityProbe, h.modelKiB))
			default:
				return nil, fmt.Errorf("unexpected package selection %q", key)
			}
		}
		return []byte(strings.Join(records, "\n")), nil
	}
	return h.fakeHost.Run(ctx, name, args...)
}

func (h *aptMixedCapacityHost) Output(ctx context.Context, name string, args ...string) ([]byte, error) {
	return h.Run(ctx, name, args...)
}

func TestAptCapacityKnownShortageSurvivesMissingOldMetadata(t *testing.T) {
	const diskFree = int64(7 << 29)
	const modelKiB = int64(2726298) // about 2.6 GiB of payload, with no network bytes
	for _, tc := range []struct{ name, uris string }{
		{"local source", "'file:/repo/model.deb' model.deb 42 SHA256:00\n"},
		{"already in archive cache", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			host := &aptMixedCapacityHost{fakeHost: newFakeHost(), modelKiB: modelKiB}
			host.uris = tc.uris
			service, _ := newService(t, host.fakeHost)
			service.Commands = host
			service.FreeBytes = func(string) (int64, error) { return diskFree, nil }
			if checked := run(t, service, RequestCheck); checked.Phase != PhaseReady || checked.DownloadBytes != 0 {
				t.Fatalf("apt check = %+v; want a ready update with zero download bytes", checked)
			}
			installed := false
			host.onInstall = func(string) { installed = true }
			state := run(t, service, RequestInstall)
			want := strconv.FormatInt(spaceMargin+modelKiB*1024-diskFree, 10)
			if state.Problem == nil || state.Problem.Code != ProblemDiskSpace || state.Problem.Detail != want ||
				state.Phase != PhaseReady || state.Current != "1" || state.Candidate != "2" || state.Target != "" ||
				installed || len(state.Records) != 0 || len(state.Rejected) != 0 {
				t.Fatalf("preflight = %+v, problem=%+v, installed=%v; want known shortage of %s bytes before changing anything",
					state, state.Problem, installed, want)
			}
			if len(host.simulations) != 2 || !slices.Contains(host.simulations[1], "--reinstall") {
				t.Fatalf("wrong install simulation: %q", host.simulations)
			}
			if len(host.metadataQueries) != 2 || len(host.metadataQueries[0]) != 2 || len(host.metadataQueries[1]) != 2 {
				t.Fatalf("metadata queries = %q; want one two-package batch per estimate", host.metadataQueries)
			}
		})
	}
}

func TestAptCapacityReplansAfterDownloadWhenDependencyPlanGrows(t *testing.T) {
	host := &aptMixedCapacityHost{fakeHost: newFakeHost(), modelKiB: 1024, legacyKnown: true}
	host.uris = networkPackage
	service, _ := newService(t, host.fakeHost)
	service.Commands = host
	const diskFree = int64(7 << 29)
	service.FreeBytes = func(string) (int64, error) { return diskFree, nil }
	checked := run(t, service, RequestCheck)
	if checked.Phase != PhaseAvailable || checked.DownloadBytes == 0 {
		t.Fatalf("check = %+v; want an available network update", checked)
	}
	downloaded := run(t, service, RequestDownload)
	if downloaded.Phase != PhaseReady || downloaded.Problem != nil {
		t.Fatalf("download = %+v, problem=%+v; want a cached candidate", downloaded, downloaded.Problem)
	}

	// The cached product's dependencies may resolve differently by the next
	// request, even when the product version and disk availability are held fixed.
	host.modelKiB = 2726298
	host.uris = "'file:/repo/new-model.deb' model.deb 42 SHA256:00\n"
	installed := false
	host.onInstall = func(string) { installed = true }
	held := run(t, service, RequestInstall)
	want := strconv.FormatInt(spaceMargin+(host.modelKiB+1)*1024-diskFree, 10)
	if held.Phase != PhaseReady || held.Problem == nil || held.Problem.Code != ProblemDiskSpace ||
		held.Problem.Detail != want || installed || held.Target != "" || held.Current != "1" ||
		len(held.Records) != 1 || held.Records[0].Kind != RecordDownloaded {
		t.Fatalf("install = %+v, problem=%+v, installed=%v; want fresh shortage %s after download", held, held.Problem, installed, want)
	}
	if len(host.simulations) != 3 || slices.Contains(host.simulations[1], "--reinstall") || !slices.Contains(host.simulations[2], "--reinstall") {
		t.Fatalf("simulations not matched to their respective actions: %q", host.simulations)
	}
}

func TestAptCapacityUnknownLegacySizeWarnsButDoesNotBlock(t *testing.T) {
	host := &aptMixedCapacityHost{fakeHost: newFakeHost(), modelKiB: 1024}
	host.uris = networkPackage
	service, _ := newService(t, host.fakeHost)
	service.Commands = host
	service.FreeBytes = func(string) (int64, error) { return 4 << 30, nil }
	for _, tc := range []struct {
		request string
		phase   Phase
	}{
		{RequestCheck, PhaseAvailable},
		{RequestDownload, PhaseReady},
	} {
		state := run(t, service, tc.request)
		if state.Phase != tc.phase || !state.SpaceEstimateIncomplete || state.Problem != nil {
			t.Fatalf("%s = %+v, problem=%+v; want phase %s with only the non-blocking size warning",
				tc.request, state, state.Problem, tc.phase)
		}
	}
	host.uris = "" // the archive is cached
	if err := service.Run(t.Context(), Request{Kind: RequestInstall, By: ByAutomatic}); err != nil {
		t.Fatal(err)
	}
	state := load(t, service)
	if state.Phase != PhaseUpToDate || state.Current != "2" || state.SpaceEstimateIncomplete ||
		state.Problem != nil || len(state.Records) != 2 || state.Records[0].Kind != RecordUpdated {
		t.Fatalf("after install = %+v, problem=%+v; want successful automatic install and cleared warning", state, state.Problem)
	}
}

func TestAptSizeMetadataOnlyAnOmittedSizeIsCompatible(t *testing.T) {
	const identity = "Package: candidate\nVersion: 1\nArchitecture: all\n"
	const query = "apt-cache --no-all-versions show candidate:all=1"
	for _, c := range []struct {
		name, output         string
		wantKiB              int64
		wantKnown, wantError bool
	}{
		{"old package omits estimate", identity, 0, false, false},
		{"real zero", identity + "Installed-Size: 0\n", 0, true, false},
		{"lowercase, tabs and leading/trailing whitespace", "package:candidate\r\nversion:\t1\r\narchitecture: all \r\ninstalled-size:\t 3145728 \t\r\n", 3145728, true, false},
		{"folded description is not a size", identity + "Description: a model\n Installed-Size: would-be description text\n", 0, false, false},
		{"empty size is not missing", identity + "Installed-Size:\t\n", 0, false, true},
		{"broken metadata", identity + "Installed-Size: -1\n", 0, false, true},
		{"duplicate size with different case", identity + "Installed-Size: 1\ninstalled-size: 2\n", 0, false, true},
		{"overflow", identity + "Installed-Size: 9223372036854775808\n", 0, false, true},
		{"wrong package or arch", "Package: candidate\nVersion: 1\nArchitecture: i386\n", 0, false, true},
		{"mixed records", identity + "\n" + identity, 0, false, true},
		{"size outside its stanza", identity + "\nInstalled-Size: 1\n", 0, false, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			s := &Service{Commands: answering{Commands: newFakeHost(), answers: map[string]answer{
				query: {c.output, nil},
			}}}
			key := "candidate:all=1"
			sizes, err := s.aptInstalledSizes(t.Context(), []string{key})
			got := sizes[key]
			if got.kib != c.wantKiB || got.known != c.wantKnown || (err != nil) != c.wantError {
				t.Fatalf("size=%+v, err=%v; want size=%d, known=%t, error=%t", got, err, c.wantKiB, c.wantKnown, c.wantError)
			}
		})
	}
}

func TestAptCapacityFallsBackWithoutLosingKnownShortage(t *testing.T) {
	sim := "apt-get " + strings.Join(aptInstall([]string{"a-nas=2"}, "--simulate", "--reinstall"), " ")
	const prefix = "apt-cache --no-all-versions show "
	const native = "model:amd64=1"
	const foreign = "model:i386=1"
	const local = "Package: model\nVersion: 1\nArchitecture: amd64\nInstalled-Size: 8192\n"
	for _, c := range []struct {
		name        string
		batch       answer
		retryNative bool
	}{
		{"one exact result silently omitted", answer{local, nil}, false},
		{"duplicate result", answer{local + "\n" + local, nil}, true},
		{"apt returned an error", answer{"E: no package found", errors.New("exit status 100")}, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			var queries []string
			s := &Service{
				FreeBytes: func(string) (int64, error) { return spaceMargin, nil },
				Commands: answering{
					Commands: newFakeHost(),
					answers: map[string]answer{
						sim:                             {"Inst model (1 test [amd64])\nInst model:i386 (1 test [i386])\n", nil},
						prefix + native + " " + foreign: c.batch,
						prefix + native:                 {local, nil},
						prefix + foreign:                {"E: no package found", errors.New("exit status 100")},
					},
					seen: func(line string) { queries = append(queries, line) },
				},
			}
			state := State{}
			if s.aptEnoughSpace(t.Context(), &state, []string{"a-nas=2"}, nil, true, ProblemInstall) ||
				state.SpaceEstimateIncomplete || state.Problem == nil || state.Problem.Code != ProblemDiskSpace ||
				state.Problem.Detail != strconv.Itoa(8192*1024) {
				t.Fatalf("problem = %+v; want shortage from the known architecture", state.Problem)
			}
			want := []string{sim, prefix + native + " " + foreign}
			if c.retryNative {
				want = append(want, prefix+native)
			}
			want = append(want, prefix+foreign)
			if !slices.Equal(queries, want) {
				t.Fatalf("queries = %q; want failed batch followed by exact one-package reads %q", queries, want)
			}
		})
	}
}

func TestCommandOutputSeparatesSuccessfulWarnings(t *testing.T) {
	for _, tc := range []struct {
		name, exit, want string
		wantError        bool
	}{
		{"success", "0", "Package: fixture", false},
		{"failure", "1", "Package: fixture\nW: diagnostic", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := execCommands{}.Output(t.Context(), "sh", "-c",
				`printf 'Package: fixture'; printf 'W: diagnostic' >&2; exit "$1"`, "apt-fixture", tc.exit)
			if string(got) != tc.want || (err != nil) != tc.wantError {
				t.Fatalf("output = %q, err = %v; want %q, error=%t", got, err, tc.want, tc.wantError)
			}
		})
	}
}

func TestAptCapacityDoesNotReusePreviewAfterManualRevert(t *testing.T) {
	for _, legacyKnown := range []bool{false, true} {
		t.Run(fmt.Sprintf("new plan has the legacy size=%t", legacyKnown), func(t *testing.T) {
			host := &aptMixedCapacityHost{fakeHost: newFakeHost(), modelKiB: 1024, legacyKnown: !legacyKnown}
			host.versions = []string{"1", "2", "3"}
			host.installed["a-nas"] = "2"
			service, _ := newService(t, host.fakeHost)
			service.Commands = host
			service.FreeBytes = func(string) (int64, error) { return 8 << 30, nil }
			before := State{Phase: PhaseReady, Current: "2", Previous: "1", Candidate: "3", SpaceEstimateIncomplete: legacyKnown}
			if err := service.Store.Save(before); err != nil {
				t.Fatal(err)
			}
			host.onInstall = func(version string) {
				if version == "1" {
					host.legacyKnown = legacyKnown
				}
			}
			got := run(t, service, RequestRevert)
			offered := got.Phase == PhaseAvailable || got.Phase == PhaseReady
			if got.Current != "1" || host.installed["a-nas"] != "1" || host.ran("apt-get update") ||
				got.SpaceEstimateIncomplete != (offered && !legacyKnown) ||
				(offered && (got.Candidate != "3" || len(host.simulations) != 1)) {
				t.Fatalf("after revert = %+v, plan simulations = %v; want a fresh warning only for an offered candidate", got, host.simulations)
			}
		})
	}
}

// A candidate that is withdrawn takes the notice about its sizes with it,
// however the operation that withdrew it ended.
func TestAptSizeNoticeGoesWithTheCandidate(t *testing.T) {
	t.Run("the failed install went back", func(t *testing.T) {
		host := &aptMixedCapacityHost{fakeHost: newFakeHost(), modelKiB: 1024}
		service, _ := newService(t, host.fakeHost)
		service.Commands = host
		service.FreeBytes = func(string) (int64, error) { return 8 << 30, nil }
		host.checkFails["2"] = true
		if state := run(t, service, RequestCheck); state.Phase != PhaseReady || !state.SpaceEstimateIncomplete {
			t.Fatalf("check = %+v; want 2 ready with the notice", state)
		}
		state := run(t, service, RequestInstall)
		if state.Phase != PhaseRolledBack || state.Candidate != "" || state.SpaceEstimateIncomplete {
			t.Fatalf("after going back = %+v; want neither the candidate nor its notice", state)
		}
	})
	t.Run("the plan after a revert was cut and then failed", func(t *testing.T) {
		host := &aptMixedCapacityHost{fakeHost: newFakeHost(), modelKiB: 1024}
		host.versions = []string{"1", "2", "3"}
		host.installed["a-nas"], host.installed["a-nas-host"] = "2", "2"
		service, _ := newService(t, host.fakeHost)
		service.Commands = host
		service.FreeBytes = func(string) (int64, error) { return 8 << 30, nil }
		before := State{Phase: PhaseReady, Current: "2", Previous: "1", Candidate: "3", SpaceEstimateIncomplete: true}
		if err := service.Store.Save(before); err != nil {
			t.Fatal(err)
		}
		cutRevertPlan(t, service, host.fakeHost, RequestRevert, false)
		host.urisErr = errExit
		state := run(t, service, RequestBoot)
		if state.Phase != PhaseCheckFailed || state.Current != "1" || state.Candidate != "" || state.SpaceEstimateIncomplete {
			t.Fatalf("after the resumed plan failed = %+v; want neither the candidate nor its notice", state)
		}
	})
}

// A disk already below the margin is told everything the update needs at
// once, not first the margin and, with that freed, the packages.
func TestAptCapacityNamesTheWholeShortageAtOnce(t *testing.T) {
	const free = int64(1 << 30)
	const modelBytes, archiveBytes = int64(12800 * 1024), int64(45_000_000)
	for _, tc := range []struct {
		request string
		phase   Phase
	}{{RequestDownload, PhaseAvailable}, {RequestInstall, PhaseReady}} {
		t.Run(tc.request, func(t *testing.T) {
			host := &aptCapacityHost{fakeHost: newFakeHost()}
			service, _ := newService(t, host.fakeHost)
			service.Commands = host
			service.FreeBytes = func(string) (int64, error) { return free, nil }
			host.uris = networkPackage
			if err := service.Store.Save(State{Phase: tc.phase, Candidate: "2", Current: "1"}); err != nil {
				t.Fatal(err)
			}
			state := run(t, service, tc.request)
			want := strconv.FormatInt(spaceMargin+modelBytes+archiveBytes-free, 10)
			if state.Phase != tc.phase || state.Problem == nil || state.Problem.Code != ProblemDiskSpace || state.Problem.Detail != want {
				t.Fatalf("state = %+v, problem = %+v; want a shortage of %s bytes", state, state.Problem, want)
			}

			// apt may fail to plan on a full disk; the shortage is the reason.
			host.urisErr = errExit
			state = run(t, service, tc.request)
			want = strconv.FormatInt(spaceMargin-free, 10)
			if state.Problem == nil || state.Problem.Code != ProblemDiskSpace || state.Problem.Detail != want {
				t.Fatalf("with apt failing, problem = %+v; want the known shortage of %s bytes", state.Problem, want)
			}
		})
	}
}
