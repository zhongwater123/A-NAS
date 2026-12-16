package updater

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"math"
	"net/textproto"
	"regexp"
	"strconv"
	"strings"
)

// apt's C-locale simulation emits one Inst line for each package unpacked.
// Only use the selected version and architecture, not the origin text or
// apt's suggested removals. The latter need not have freed space at unpack.
var aptUnpack = regexp.MustCompile(`^Inst ([a-z0-9+.-]+)(?::[a-z0-9-]+)? (?:\[[^\s]+\] )?\(([^\s()]+) .*\[([a-z0-9-]+)\]\)(?:\s|$)`)

type aptEstimate struct {
	knownBytes int64
	incomplete bool
}

func aptMetadataKey(name, version, arch string) string {
	return name + ":" + arch + "=" + version
}

type installedSize struct {
	kib   int64
	known bool
}

func (s *Service) aptUnpackEstimate(ctx context.Context, packages []string, reinstall bool) (aptEstimate, error) {
	flags := []string{"--simulate"}
	if reinstall {
		flags = append(flags, "--reinstall")
	}
	output, err := s.Commands.Run(ctx, "apt-get", aptInstall(packages, flags...)...)
	if err != nil {
		return aptEstimate{}, fmt.Errorf("apt cannot simulate installation: %s", lastLines(string(output), 3))
	}
	var estimate aptEstimate
	var planErr error
	var keys []string
	lines := bufio.NewScanner(bytes.NewReader(output))
	for lines.Scan() {
		line := lines.Text()
		if !strings.HasPrefix(line, "Inst ") {
			continue
		}
		fields := aptUnpack.FindStringSubmatch(line)
		if fields == nil {
			planErr = errors.Join(planErr, fmt.Errorf("could not read apt unpack plan: %q", line))
			continue
		}
		keys = append(keys, aptMetadataKey(fields[1], fields[2], fields[3]))
	}

	// Keep unambiguous batch results and retry omitted keys individually.
	// If the whole response is suspect, retry every key so a known
	// shortage still takes priority over an unrelated metadata error.
	var sizes map[string]installedSize
	if len(keys) > 1 {
		sizes, _ = s.aptInstalledSizes(ctx, keys)
	}
	for _, key := range keys {
		size, ok := sizes[key]
		if !ok {
			one, err := s.aptInstalledSizes(ctx, []string{key})
			if err != nil {
				planErr = errors.Join(planErr, err)
				continue
			}
			size = one[key]
		}
		if !size.known {
			estimate.incomplete = true
			continue
		}
		if size.kib > (math.MaxInt64-estimate.knownBytes)/1024 {
			return aptEstimate{}, fmt.Errorf("apt unpack estimate exceeds supported size")
		}
		estimate.knownBytes += size.kib * 1024
	}
	return estimate, errors.Join(planErr, lines.Err())
}

func (s *Service) aptInstalledSizes(ctx context.Context, keys []string) (map[string]installedSize, error) {
	// Output: a successful query can still warn on standard error, which is
	// not part of a stanza.
	output, err := s.Commands.Output(ctx, "apt-cache", append([]string{"--no-all-versions", "show"}, keys...)...)
	if err != nil {
		return nil, fmt.Errorf("cannot read apt metadata for %s: %s", strings.Join(keys, ", "), lastLines(string(output), 3))
	}
	// apt-cache show emits Debian control stanzas. Reuse the standard
	// RFC822-style header reader for case-insensitive fields, horizontal
	// whitespace, continuation lines, and duplicate field detection.
	in := bufio.NewReader(io.MultiReader(bytes.NewReader(output), strings.NewReader("\n\n")))
	reader := textproto.NewReader(in)
	want := make(map[string]struct{}, len(keys))
	for _, key := range keys {
		want[key] = struct{}{}
	}
	results := make(map[string]installedSize, len(want))
	for {
		fields, err := reader.ReadMIMEHeader()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, fmt.Errorf("invalid apt metadata: %w", err)
		}
		if len(fields) == 0 {
			continue
		}
		key := aptMetadataKey(fields.Get("Package"), fields.Get("Version"), fields.Get("Architecture"))
		if _, ok := want[key]; !ok {
			return nil, fmt.Errorf("apt returned unexpected package metadata for %s", key)
		}
		if _, exists := results[key]; exists {
			return nil, fmt.Errorf("multiple apt metadata records for %s", key)
		}
		for _, field := range []string{"Package", "Version", "Architecture", "Installed-Size"} {
			if len(fields.Values(field)) > 1 {
				return nil, fmt.Errorf("duplicate apt metadata field %s for %s", field, key)
			}
		}
		sizes := fields.Values("Installed-Size")
		if len(sizes) == 0 {
			results[key] = installedSize{} // valid legacy package; the field is optional
			continue
		}
		size, err := strconv.ParseUint(sizes[0], 10, 63)
		if err != nil {
			return nil, fmt.Errorf("invalid Installed-Size for %s", key)
		}
		results[key] = installedSize{kib: int64(size), known: true}
	}
	for _, key := range keys {
		if _, ok := results[key]; !ok {
			return results, fmt.Errorf("apt did not return matching metadata for %s", key)
		}
	}
	return results, nil
}

// previewCandidateSpace is advisory; download and install still calculate
// their own plan right before performing the requested action.
func (s *Service) previewCandidateSpace(ctx context.Context, state *State) {
	state.SpaceEstimateIncomplete = false
	if state.Candidate != "" && (state.Phase == PhaseAvailable || state.Phase == PhaseReady) {
		packages, err := s.releaseArguments(ctx, state.Candidate)
		if err != nil {
			state.SpaceEstimateIncomplete = true
			return
		}
		estimate, _ := s.aptUnpackEstimate(ctx, packages, true)
		state.SpaceEstimateIncomplete = estimate.incomplete
	}
}

// A successful revert or a resumed operation can change what the candidate
// needs without fetching a new source index. An untouched failure still
// shows the same candidate and its previous preview.
func (s *Service) refreshSpacePreviewIfChanged(ctx context.Context, state *State, previousCurrent, previousCandidate string) {
	if previousCurrent != state.Current || previousCandidate != state.Candidate {
		s.previewCandidateSpace(ctx, state)
	}
}

// roomFor plans what fetching and unpacking the packages takes and checks the
// system disk for all of it, so that a shortage names everything missing. It
// returns the files to fetch, or false with the reason left in the state.
func (s *Service) roomFor(ctx context.Context, state *State, packages []string, reinstall bool, problemCode string) ([]download, bool) {
	files, err := s.downloads(ctx, packages, reinstall)
	if err != nil {
		// apt may have failed because the disk is full: that is the reason then.
		if s.enoughSpace(state, 0) {
			state.Problem = &Problem{Code: problemCode, Detail: err.Error()}
		}
		return nil, false
	}
	return files, s.aptEnoughSpace(ctx, state, packages, files, reinstall, problemCode)
}

func (s *Service) aptEnoughSpace(ctx context.Context, state *State, packages []string, files []download, reinstall bool, problemCode string) bool {
	estimate, planErr := s.aptUnpackEstimate(ctx, packages, reinstall)
	state.SpaceEstimateIncomplete = estimate.incomplete
	known := estimate.knownBytes
	var err error
	if known > math.MaxInt64-spaceMargin {
		err = fmt.Errorf("apt unpack estimate exceeds supported size")
	}
	for _, file := range files {
		if err != nil {
			break
		}
		if file.size < 0 || file.size > math.MaxInt64-spaceMargin-known {
			err = fmt.Errorf("apt download and unpack estimate exceeds supported size")
			break
		}
		known += file.size
	}
	if err == nil {
		// A known shortage remains actionable even if other package sizes are
		// missing. A successful check here only clears the known subset.
		var missing int64
		missing, err = s.missingSpace("/", known)
		if err == nil && missing > 0 {
			state.Problem = &Problem{Code: ProblemDiskSpace, Detail: strconv.FormatInt(missing, 10)}
			return false
		}
	}
	err = errors.Join(err, planErr)
	if err == nil {
		return true
	}
	state.Problem = &Problem{Code: problemCode, Detail: err.Error()}
	return false
}
