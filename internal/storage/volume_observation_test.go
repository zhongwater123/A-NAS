package storage_test

import (
	"slices"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/hoststate"
	"github.com/zhongwater123/A-NAS/internal/storage"
)

func TestListVolumesDoesNotBorrowAnotherMountsState(t *testing.T) {
	ctx := t.Context()
	reader := spareDiskReader(t)
	registered := []string{"disk:fake-data-01", "disk:fake-data-02"}
	service := newService(t, reader, &recordingExecutor{}, storage.Options{NewID: planIDs()})
	plan, err := service.PlanVolume(ctx, storageAdministrator, registered, storage.LayoutMirror)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := service.ConfirmPlan(ctx, storageAdministrator, plan.ID, plan.ConfirmationPhrase); err != nil {
		t.Fatal(err)
	}
	if _, err := service.ExecutePlan(ctx, storageAdministrator, plan.ID); err != nil {
		t.Fatal(err)
	}
	readVolume := func(t *testing.T) storage.Volume {
		t.Helper()
		volumes, err := service.ListVolumes(ctx)
		if err != nil || len(volumes) != 1 {
			t.Fatalf("ListVolumes() = %+v, %v; want one registered volume", volumes, err)
		}
		return volumes[0]
	}
	offline := readVolume(t)
	originalDisks := slices.Clone(reader.state.Disks)
	const foreignUUID = "different-volume"
	const liveCapacity, liveAvailable = uint64(700_000_000_000), uint64(80_000_000_000)
	for _, tc := range []struct {
		name      string
		uuid      string
		foreign   bool
		readOnly  bool
		noDetails bool
	}{
		{"another writable volume", foreignUUID, true, false, false},
		{"another read-only volume", foreignUUID, true, true, false},
		{"the registered mount returns", strings.ToUpper(volumeUUID), false, false, false},
		{"older host gives only disk observations", "", false, false, true},
		{"older host does not report the mount UUID", "", false, false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			reader.state.Disks = slices.Clone(originalDisks)
			mounted := registered
			if tc.foreign {
				mounted = []string{"disk:fake-data-03"}
			}
			mountVolume(reader, mounted, 100,
				[]hoststate.ProfileUsage{{Profile: hoststate.ProfileSingle, UsedBytes: 100}}, nil)
			reader.state.DataVolume.FilesystemUUID = tc.uuid
			reader.state.DataVolume.Operation = hoststate.VolumeOperationBalance
			reader.state.DataVolume.Restoring = true
			if tc.noDetails {
				reader.state.DataVolume = nil
			}
			for i := range reader.state.Disks {
				disk := &reader.state.Disks[i]
				if disk.ID.String() == registered[0] {
					// The member is visible even while this volume is offline.
					disk.Signatures = []hoststate.Signature{{Type: "btrfs", UUID: volumeUUID}}
				}
				if disk.ID.String() == mounted[0] {
					capacity, available := liveCapacity, liveAvailable
					disk.FilesystemCapacityBytes, disk.FilesystemAvailableBytes = &capacity, &available
					disk.FilesystemReadOnly = tc.readOnly
				}
			}

			volume := readVolume(t)
			if !slices.Equal(volume.DiskIDs, registered) || volume.FilesystemUUID != volumeUUID {
				t.Fatalf("registered identity changed: %+v", volume)
			}
			if tc.foreign {
				if volume.State != storage.VolumeStateUnavailable || volume.AvailableBytes != nil || volume.CapacityBytes != offline.CapacityBytes {
					t.Fatalf("foreign %s: state=%s capacity=%d free=%v; want unavailable, registered capacity %d and no free bytes",
						tc.uuid, volume.State, volume.CapacityBytes, volume.AvailableBytes, offline.CapacityBytes)
				}
			} else if volume.State != storage.VolumeStateAvailable || volume.AvailableBytes == nil ||
				*volume.AvailableBytes != liveAvailable || volume.CapacityBytes != liveCapacity {
				t.Fatalf("registered or legacy mount = %+v; want online with host filesystem usage", volume)
			}
			if tc.foreign || tc.uuid == "" {
				if volume.Conversion != nil || volume.Spread != nil || volume.Restoring || len(volume.MissingDisks) != 1 ||
					volume.MissingDisks[0].ID != registered[1] || volume.MissingDisks[0].CapacityBytes == 0 {
					t.Fatalf("without a matching UUID: %+v; want only the registered missing member from offline observations", volume)
				}
			} else if volume.Conversion == nil || volume.Conversion.State != storage.ConversionRunning ||
				!volume.Restoring || len(volume.MissingDisks) != 0 {
				t.Fatalf("matching mount = %+v; want live conversion and restoration", volume)
			}
		})
	}
}
