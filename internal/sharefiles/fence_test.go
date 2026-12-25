package sharefiles

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/filebroker"
	"github.com/zhongwater123/A-NAS/internal/files"
	"github.com/zhongwater123/A-NAS/internal/shares"
)

func TestFenceDrainsInFlightPublishAndRejectsLaterPublication(t *testing.T) {
	local := NewLocal(nil, nil)
	started := make(chan struct{})
	release := make(chan struct{})
	finished := make(chan struct{})
	go func() {
		defer close(finished)
		_ = local.publish(context.Background(), "share", func() error { close(started); <-release; return nil })
	}()
	<-started
	fenced := make(chan struct{})
	go func() { _ = local.Fence(context.Background(), "share"); close(fenced) }()
	select {
	case <-fenced:
		t.Fatal("fence returned while a publish could still complete")
	case <-time.After(20 * time.Millisecond):
	}
	close(release)
	<-finished
	<-fenced
	published := false
	err := local.publish(context.Background(), "share", func() error { published = true; return nil })
	if !errors.Is(err, shares.ErrInactive) || published {
		t.Fatalf("late publication: %v, %v", published, err)
	}
}

// A file that is in the folder must not be reported as not saved: the
// recipient would save it again beside the first.
func TestASavedFileIsNotReportedAsFailed(t *testing.T) {
	cause := errors.New("input/output error")
	for _, test := range []struct{ err, want error }{
		{nil, nil},
		{fmt.Errorf("%w: %w", files.ErrUploadUnlisted, cause), nil},
		{fmt.Errorf("%w: %w", files.ErrUploadUnsettled, cause), shares.ErrPublicationUnknown},
		{fmt.Errorf("%w: gone", filebroker.ErrUnavailable), shares.ErrPublicationUnknown},
		{files.ErrForbidden, files.ErrForbidden},
	} {
		if got := publicationError(test.err); !errors.Is(got, test.want) || (got == nil) != (test.want == nil) {
			t.Errorf("publicationError(%v) = %v, want %v", test.err, got, test.want)
		}
	}
}
