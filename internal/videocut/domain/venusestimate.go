package domain

import (
	"math"
	"slices"
	"time"
)

// How long a Venus project still takes (docs/architecture/venus-generate.md,
// 决策 7, PRD M5-1): three stages added up — uploading, analysing, then
// generating — each from what this project and this NAS have measured so
// far, a default where there is nothing yet. Pure: the sweep reads the
// measures and keeps what this gives.

// The defaults where nothing is measured yet (docs/specs/venus.md, 本稿补充
// 的默认规则). Provisional: to be measured on the experimental NAS with the
// evaluation footage, then written there and here together.
const (
	// VenusDefaultAnalysisSeconds is a video's analysis.
	VenusDefaultAnalysisSeconds = 90
)

// VenusDefaultStepSeconds are a Venus job's steps after the analysis, which
// the generating stage adds up. The pick is a round of VNAS: the model scores
// the pictures (77 to 192 s measured), compares them (122 to 211 s), then
// picks the film (65 to 142 s), some 4.5 to 7 minutes in all (docs/research/
// venus-pick-by-pictures.md).
var VenusDefaultStepSeconds = map[string]float64{
	"venus-song":     5,
	"venus-pictures": 30,
	"pick":           400,
	"arrange":        30,
}

// VenusGeneratingSteps are the steps the generating stage counts, in order.
var VenusGeneratingSteps = []string{"venus-song", "venus-pictures", "pick", "arrange"}

// VenusEstimateEvery is how often an estimate is worked out again; between
// times the one given counts down.
const VenusEstimateEvery = 30 * time.Second

// VenusSlowBy is how far past its first estimate a project is 比预计慢.
const VenusSlowBy = 1.5

// venusSlowLeast is the least first estimate slow is judged against, so
// that one of a few seconds does not make a project slow at once (author's
// default).
const venusSlowLeast = 60

// VenusEstimateFile is a selected video of the project.
type VenusEstimateFile struct {
	Size int64
	// Added is when it was given to the project, zero before.
	Added time.Time
	// Analysis is done, skipped or the analysis going on; Analysed when it
	// ended.
	Analysis string
	Analysed time.Time
}

func (f VenusEstimateFile) given() bool    { return !f.Added.IsZero() }
func (f VenusEstimateFile) analysed() bool { return f.Analysis == "done" || f.Analysis == "skipped" }

// VenusEstimateInput is what an estimate reads.
type VenusEstimateInput struct {
	State VenusState
	Now   time.Time
	// UploadStarted is when the project began uploading.
	UploadStarted *time.Time
	Files         []VenusEstimateFile
	// LocalAnalysis is a video's analysis on this NAS lately, in seconds,
	// 0 when none was measured.
	LocalAnalysis float64
	// LocalSteps are each generating step's time on this NAS lately.
	LocalSteps map[string]float64
	// The project's job: the steps done, and the one running since when.
	Done         map[string]bool
	Running      string
	RunningSince time.Time
}

// VenusAnalysisTimes are how long each analysed video of files took, in the
// order they ended: from when it was given, or the one before ended,
// whichever is later, to when it ended — the analysis takes one video at a
// time, so a video waiting for the one before is not its own time.
func VenusAnalysisTimes(files []VenusEstimateFile) []float64 {
	var done []VenusEstimateFile
	for _, f := range files {
		if f.Analysis == "done" && f.given() && !f.Analysed.IsZero() {
			done = append(done, f)
		}
	}
	slices.SortStableFunc(done, func(a, b VenusEstimateFile) int { return a.Analysed.Compare(b.Analysed) })
	var times []float64
	var last time.Time
	for _, f := range done {
		start := f.Added
		if last.After(start) {
			start = last
		}
		times = append(times, max(f.Analysed.Sub(start).Seconds(), 0))
		last = f.Analysed
	}
	return times
}

func mean(values []float64) float64 {
	if len(values) == 0 {
		return 0
	}
	sum := 0.0
	for _, v := range values {
		sum += v
	}
	return sum / float64(len(values))
}

// VenusEstimate is how many seconds project in still takes; false when it
// gives none: queued (the page says 排队中 instead), uploading before a
// video is given, or in a state that is not on its way.
func VenusEstimate(in VenusEstimateInput) (int, bool) {
	if in.State != VenusUploading && in.State != VenusGenerating {
		return 0, false
	}
	total := 0.0
	if in.State == VenusUploading {
		upload, ok := in.upload()
		if !ok {
			return 0, false
		}
		total += upload
	}
	total += in.analysis() + in.generating()
	// Up to the second, not past it for a rounding error.
	return int(math.Ceil(total - 1e-6)), true
}

// upload is the bytes not given yet at the speed this project has given
// the rest: the size given over the time from starting to the last given.
func (in VenusEstimateInput) upload() (float64, bool) {
	var given, left int64
	var last time.Time
	for _, f := range in.Files {
		if f.given() {
			given += f.Size
			if f.Added.After(last) {
				last = f.Added
			}
		} else {
			left += f.Size
		}
	}
	if left == 0 {
		return 0, true
	}
	if given == 0 || in.UploadStarted == nil {
		return 0, false
	}
	took := last.Sub(*in.UploadStarted).Seconds()
	if took <= 0 {
		return 0, false
	}
	return float64(left) / (float64(given) / took), true
}

// analysis is the videos not analysed yet, each taking as long as this
// project's took on average, else this NAS's lately, else the default.
func (in VenusEstimateInput) analysis() float64 {
	left := 0
	for _, f := range in.Files {
		if !f.analysed() {
			left++
		}
	}
	each := mean(VenusAnalysisTimes(in.Files))
	if each == 0 {
		each = in.LocalAnalysis
	}
	if each == 0 {
		each = VenusDefaultAnalysisSeconds
	}
	return float64(left) * each
}

// generating is the steps not done, each as long as on this NAS lately,
// else the default; the one running less the time it has run, not below 0.
func (in VenusEstimateInput) generating() float64 {
	total := 0.0
	for _, step := range VenusGeneratingSteps {
		if in.Done[step] {
			continue
		}
		each := in.LocalSteps[step]
		if each == 0 {
			each = VenusDefaultStepSeconds[step]
		}
		if step == in.Running && !in.RunningSince.IsZero() {
			each = max(each-in.Now.Sub(in.RunningSince).Seconds(), 0)
		}
		total += each
	}
	return total
}

// VenusKeptEstimate is an estimate as kept on the project: the one last
// given and when, and the first and when.
type VenusKeptEstimate struct {
	Seconds int
	At      time.Time
	First   int
	Started time.Time
}

// VenusNextEstimate is what to keep given worked out at now, from the one
// kept (nil for none), and whether to keep it: not within VenusEstimateEvery
// of the last; never more than the last counted down, so that it does not
// go up (每 30 秒刷新、不倒涨).
func VenusNextEstimate(kept *VenusKeptEstimate, worked int, now time.Time) (VenusKeptEstimate, bool) {
	if kept == nil {
		return VenusKeptEstimate{Seconds: worked, At: now, First: worked, Started: now}, true
	}
	if now.Sub(kept.At) < VenusEstimateEvery {
		return *kept, false
	}
	next := *kept
	next.Seconds, next.At = min(worked, kept.remaining(now)), now
	return next, true
}

func (k VenusKeptEstimate) remaining(now time.Time) int {
	return max(k.Seconds-int(now.Sub(k.At).Seconds()), 0)
}

// VenusShownEstimate is what the page shows of a kept estimate at now: the
// seconds left, counted down since it was kept, and whether more than
// VenusSlowBy times the first has passed since it was given (比预计慢).
func VenusShownEstimate(kept VenusKeptEstimate, now time.Time) (remaining int, slow bool) {
	first := max(kept.First, venusSlowLeast)
	return kept.remaining(now), now.Sub(kept.Started).Seconds() > VenusSlowBy*float64(first)
}
