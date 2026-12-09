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
		kib, known, err := s.aptInstalledKiB(ctx, fields[1], fields[2], fields[3])
		if err != nil {
			planErr = errors.Join(planErr, err)
			continue
		}
		if !known {
			estimate.incomplete = true
			continue
		}
		if kib > (math.MaxInt64-estimate.knownBytes)/1024 {
			return aptEstimate{}, fmt.Errorf("apt unpack estimate exceeds supported size")
		}
		estimate.knownBytes += kib * 1024
	}
	return estimate, errors.Join(planErr, lines.Err())
}

func (s *Service) aptInstalledKiB(ctx context.Context, name, version, arch string) (int64, bool, error) {
	key := name + ":" + arch + "=" + version
	output, err := s.Commands.Run(ctx, "apt-cache", "--no-all-versions", "show", key)
	if err != nil {
		return 0, false, fmt.Errorf("cannot read apt metadata for %s: %s", key, lastLines(string(output), 3))
	}
	// apt-cache show emits a Debian control stanza. Reuse the standard
	// RFC822-style header reader for case-insensitive fields, horizontal
	// whitespace, continuation lines, and duplicate field detection.
	reader := bufio.NewReader(io.MultiReader(bytes.NewReader(output), strings.NewReader("\n\n")))
	fields, err := textproto.NewReader(reader).ReadMIMEHeader()
	if err != nil {
		return 0, false, fmt.Errorf("invalid apt metadata for %s: %w", key, err)
	}
	remainder, err := io.ReadAll(reader)
	if err != nil {
		return 0, false, err
	}
	if len(bytes.TrimSpace(remainder)) != 0 {
		return 0, false, fmt.Errorf("multiple apt metadata records for %s", key)
	}
	for _, field := range []string{"Package", "Version", "Architecture", "Installed-Size"} {
		if len(fields.Values(field)) > 1 {
			return 0, false, fmt.Errorf("duplicate apt metadata field %s for %s", field, key)
		}
	}
	if fields.Get("Package") != name || fields.Get("Version") != version || fields.Get("Architecture") != arch {
		return 0, false, fmt.Errorf("apt did not return matching metadata for %s", key)
	}
	sizes := fields.Values("Installed-Size")
	if len(sizes) == 0 {
		return 0, false, nil // valid legacy package; the field is optional
	}
	size, err := strconv.ParseUint(sizes[0], 10, 63)
	if err != nil {
		return 0, false, fmt.Errorf("invalid Installed-Size for %s", key)
	}
	return int64(size), true, nil
}

func (s *Service) aptEnoughSpace(ctx context.Context, state *State, packages []string, files []download, reinstall bool, problemCode string) bool {
	if s.FreeBytes == nil {
		return true
	}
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
