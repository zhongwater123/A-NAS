package updater

import (
	"errors"
	"slices"
	"strings"
	"testing"
)

func TestUpdatePlanKeepsOptInPackagesAndRequiresAdvertisedRadio(t *testing.T) {
	const product = "Package: a-nas\n"
	const suggested = product + "Suggests: a-nas-hotspot-radio (= 2)\n"
	const listed = "a-nas-hotspot-radio | 2 | file:/fixture dev/main amd64 Packages\n"

	for _, tc := range []struct {
		name           string
		radio, console bool
		metadata       answer
		madison        answer
		want           []string
	}{
		{
			name: "neither optional package was installed", metadata: answer{output: suggested}, madison: answer{output: listed},
			want: []string{"a-nas=2", "a-nas-host=2"},
		},
		{
			name: "installed console follows the release", console: true, metadata: answer{output: product},
			want: []string{"a-nas=2", "a-nas-host=2", "a-nas-console=2"},
		},
		{
			name: "installed radio follows the release even if show fails", radio: true,
			metadata: answer{err: errors.New("cannot read the release metadata")},
			want:     []string{"a-nas=2", "a-nas-host=2", "a-nas-hotspot-radio=2"},
		},
		{
			name: "empty metadata does not drop installed radio", radio: true, metadata: answer{output: " \n\t"},
			want: []string{"a-nas=2", "a-nas-host=2", "a-nas-hotspot-radio=2"},
		},
		{
			name: "Suggests requires the matching radio even when madison lacks it", radio: true, metadata: answer{output: suggested},
			want: []string{"a-nas=2", "a-nas-host=2", "a-nas-hotspot-radio=2"},
		},
		{
			name: "matching radio in the source covers metadata without Suggests", radio: true, metadata: answer{output: product},
			madison: answer{output: listed},
			want:    []string{"a-nas=2", "a-nas-host=2", "a-nas-hotspot-radio=2"},
		},
		{
			name: "a source that cannot be searched does not drop installed radio", radio: true, metadata: answer{output: product},
			madison: answer{err: errors.New("cannot read the package lists")},
			want:    []string{"a-nas=2", "a-nas-host=2", "a-nas-hotspot-radio=2"},
		},
		{
			name: "legacy release leaves installed radio alone", radio: true, metadata: answer{output: product},
			want: []string{"a-nas=2", "a-nas-host=2"},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			host := newFakeHost()
			if tc.radio {
				host.installed[hotspotRadio] = "1"
			}
			if tc.console {
				host.installed["a-nas-console"] = "1"
			}
			s, _ := newService(t, host)
			// show and madison deliberately disagree in some cases; neither
			// answer is inferred from the other.
			s.Commands = answering{
				Commands: host,
				answers: map[string]answer{
					"apt-cache show a-nas=2":            tc.metadata,
					"apt-cache madison " + hotspotRadio: tc.madison,
				},
			}
			run(t, s, RequestCheck)
			var plans [][]string
			for _, call := range host.calls {
				if tail, ok := strings.CutPrefix(call, aptPlan+" "); ok {
					plans = append(plans, strings.Fields(tail))
				}
			}
			if len(plans) != 1 || !slices.Equal(plans[0], tc.want) {
				t.Fatalf("planned package sets = %v, want exactly one plan %v", plans, tc.want)
			}
		})
	}
}
