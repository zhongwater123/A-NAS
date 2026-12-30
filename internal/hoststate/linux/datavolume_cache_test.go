package linux

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"testing"
	"testing/synctest"
	"time"

	"github.com/zhongwater123/A-NAS/internal/hoststate"
)

func TestReaderVolumeAllocationAfterInterruptedProbe(t *testing.T) {
	const uuid = "09e275fe-794a-458d-8200-b6e67c55cc22"
	const other = "aaaaaaaa-0000-4000-8000-000000000000"
	const size = 500_000_000_000
	firstDevice := func(allocated uint64) string {
		return fmt.Sprintf("\tdevid 1 size %d used %d path /dev/sda1\n", size, allocated)
	}
	const second = "\tdevid 2 size 500000000000 used 480000000000 path /dev/sdb1\n"
	const third = "\tdevid 3 size 500000000000 used 0 path /dev/sdc1\n"
	const oldAllocation = 460_000_000_000
	const newAllocation = 480_000_000_000

	for _, test := range []struct {
		name    string
		reprobe bool
	}{
		{name: "request canceled", reprobe: true},
		{name: "request canceled with result", reprobe: true},
		{name: "request deadline", reprobe: true},
		{name: "probe timeout"},
		{name: "tool error"},
		{name: "incomplete result"},
		{name: "result for another UUID"},
	} {
		t.Run(test.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				bg := context.Background()
				reader := newFixtureReader(t, `{"blockdevices":[
					{"name":"sdd","size":128000000000,"type":"disk","wwn":"synthetic-system","children":[{"name":"sdd1","type":"part","fstype":"ext4","mountpoints":["/"]}]},
					{"name":"sda","size":500000000000,"type":"disk","wwn":"synthetic-one","children":[{"name":"sda1","type":"part","fstype":"btrfs","uuid":"`+uuid+`","mountpoints":["/srv/a-nas/data"]}]},
					{"name":"sdb","size":500000000000,"type":"disk","wwn":"synthetic-two","children":[{"name":"sdb1","type":"part","fstype":"btrfs","uuid":"`+uuid+`","mountpoints":[null]}]},
					{"name":"sdc","size":500000000000,"type":"disk","wwn":"synthetic-three","children":[{"name":"sdc1","type":"part","fstype":"btrfs","uuid":"`+uuid+`","mountpoints":[null]}]}
				]}`)
				reader.dependencies.readSMART = nil
				reader.dependencies.now = time.Now
				var cancel context.CancelFunc
				reads := 0
				reader.dependencies.readBtrfsDevices = func(probe context.Context, _ string) ([]byte, error) {
					reads++
					switch reads {
					case 1:
						return []byte(btrfsShow(uuid, firstDevice(oldAllocation), second, third)), nil
					case 2:
						switch test.name {
						case "request canceled":
							cancel()
							// An interrupted command need not return the context's error.
							return nil, errors.New("command interrupted")
						case "request canceled with result":
							cancel()
							return []byte(btrfsShow(uuid, firstDevice(oldAllocation), second, third)), nil
						case "request deadline", "probe timeout":
							<-probe.Done()
							return nil, probe.Err()
						case "tool error":
							return nil, errors.New("device observation unavailable")
						case "incomplete result":
							return []byte(btrfsShow(uuid, firstDevice(newAllocation), second, "\tdevid 3 size 0 used 0 path <missing disk> MISSING\n")), nil
						case "result for another UUID":
							return []byte(btrfsShow(other, firstDevice(newAllocation), second, third)), nil
						}
					}
					return []byte(btrfsShow(uuid, firstDevice(newAllocation), second, third)), nil
				}
				observe := func(ctx context.Context) []hoststate.VolumeDevice {
					t.Helper()
					state, err := reader.Read(ctx)
					if err != nil || state.DataVolume == nil || state.DataVolume.FilesystemUUID != uuid {
						t.Fatalf("Read() volume = %+v, error = %v; want the mounted volume", state.DataVolume, err)
					}
					return state.DataVolume.Devices
				}
				want := []hoststate.VolumeDevice{
					{DevID: 1, SizeBytes: size, AllocatedBytes: oldAllocation},
					{DevID: 2, SizeBytes: size, AllocatedBytes: newAllocation},
					{DevID: 3, SizeBytes: size},
				}
				if got := observe(bg); !reflect.DeepEqual(got, want) {
					t.Fatalf("initial allocation = %+v, want %+v", got, want)
				}

				time.Sleep(btrfsDevicesFor)
				attemptedAt := time.Now()
				var request context.Context
				if test.name == "request deadline" {
					request, cancel = context.WithTimeout(bg, time.Second)
				} else {
					request, cancel = context.WithCancel(bg)
				}
				defer cancel()
				if got := observe(request); got != nil {
					t.Errorf("interrupted or incomplete probe = %+v, want unknown allocation, not stale data", got)
				}
				if expired := request.Err() != nil; expired != test.reprobe {
					t.Fatalf("request expired = %t, want %t", expired, test.reprobe)
				}
				if !test.reprobe {
					if got := observe(bg); got != nil || reads != 2 {
						t.Fatalf("fresh request before negative cache expiry = %+v after %d probes, want unknown and 2 probes", got, reads)
					}
					time.Sleep(time.Until(attemptedAt.Add(btrfsDevicesFor)))
				}

				want[0].AllocatedBytes = newAllocation
				for range 2 {
					if got := observe(bg); !reflect.DeepEqual(got, want) {
						t.Fatalf("fresh allocation = %+v after %d probes, want %+v", got, reads, want)
					}
				}
				if reads != 3 {
					t.Fatalf("btrfs ran %d times, want initial, interrupted, and one successful refresh", reads)
				}
			})
		})
	}
}
