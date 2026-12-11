package httpapi_test

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/csv"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/ffmpegworker"
	"github.com/zhongwater123/A-NAS/internal/photos"
	"github.com/zhongwater123/A-NAS/internal/photosapi"
	"github.com/zhongwater123/A-NAS/internal/photoservice"
	"github.com/zhongwater123/A-NAS/internal/serviceproxy"
	"github.com/zhongwater123/A-NAS/internal/videocut/app"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// The tus receipt crosses two processes: the photo service records it with
// the upload, and VideoCut reads it back over the grant socket when the
// video is given to a project. The test lives here, where both may be
// imported: the photo service's own tests must not depend on VideoCut
// (.golangci.yml, videocut-users).

// receiptMember is the one signed-in member, as the Host Agent's session
// lookup would have it.
type receiptMember struct{ user accounts.SessionUser }

func (m receiptMember) ResolveSessionUser(_ context.Context, token string) (accounts.SessionUser, error) {
	if token != receiptToken {
		return accounts.SessionUser{}, accounts.ErrSessionNotFound
	}
	return m.user, nil
}

func (m receiptMember) ActiveProfiles(context.Context) ([]accounts.Profile, error) {
	return []accounts.Profile{{ID: m.user.UserID, Username: m.user.Username}}, nil
}

// receiptVideo reads every file as a short phone video.
type receiptVideo struct{}

func (receiptVideo) Probe(context.Context, *os.File) (ffmpegworker.Probe, error) {
	return ffmpegworker.Probe{
		Format:  ffmpegworker.ProbeFormat{Name: "mov,mp4,m4a,3gp,3g2,mj2", Duration: 12},
		Streams: []ffmpegworker.ProbeStream{{Type: "video", Codec: "h264", PixelFormat: "yuv420p", Width: 1920, Height: 1080}},
	}, nil
}
func (receiptVideo) Image(context.Context, *os.File, int) ([]byte, error) {
	return nil, ffmpegworker.ErrUnreadable
}
func (receiptVideo) Frame(context.Context, *os.File, float64, int) ([]byte, error) {
	return nil, ffmpegworker.ErrUnreadable
}
func (receiptVideo) Stream(context.Context, *os.File, ffmpegworker.StreamRequest) (io.ReadCloser, error) {
	return nil, ffmpegworker.ErrUnreadable
}

const receiptOwner, receiptToken = "user:alice", "alice-token"

func receiptWaitFor(t *testing.T, condition func() bool) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for !condition() {
		if time.Now().After(deadline) {
			t.Fatal("condition not met in time")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestTusReceiptReachesVideoCutEventsThroughTheGrantSocket(t *testing.T) {
	ctx := t.Context()
	// Unix socket paths are short; t.TempDir can exceed the limit.
	dir, err := os.MkdirTemp("", "photos")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	socket, grantSocket := filepath.Join(dir, "photos.sock"), filepath.Join(dir, "grants.sock")
	running, stop := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		done <- photoservice.Run(running, photoservice.Config{
			Root: filepath.Join(dir, "store"), SocketPath: socket, RetryInterval: 10 * time.Millisecond,
			Sessions:        receiptMember{accounts.SessionUser{UserID: receiptOwner, Username: "alice", Role: accounts.RoleMember}},
			CheckStore:      func(string) error { return nil },
			Photos:          photos.Options{DisableCapacityReserve: true, Media: receiptVideo{}},
			GrantSocketPath: grantSocket, GrantPeerUID: os.Getuid(),
			// A busy test machine must not keep AI work waiting.
			AIPressure: func(string) (float64, error) { return 0, nil },
		})
	}()
	t.Cleanup(func() { stop(); <-done }) //nolint:errcheck // Waits for Run to stop.
	client := photosapi.GrantClient(grantSocket)
	receiptWaitFor(t, func() bool { _, err := client.List(ctx); return err == nil })

	root := t.TempDir()
	if err := app.WriteDemoCatalog(filepath.Join(root, app.CatalogDir)); err != nil {
		t.Fatal(err)
	}
	store, err := app.Open(ctx, root, app.Options{Grants: client})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	content := make([]byte, 600)
	binary.BigEndian.PutUint32(content, 24)
	copy(content[4:], "ftypisom")
	content[len(content)-1] = 2
	modified := time.UnixMilli(1_791_500_000_000).UTC()
	file := domain.VenusLocalFile{Name: "receipt.mp4", Size: int64(len(content)), ModifiedAt: modified, Read: true}
	work, _, err := store.CreateVenusProject(ctx, receiptOwner, "create", []domain.VenusLocalFile{file})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.GenerateVenus(ctx, receiptOwner, work.ID, "generate"); err != nil {
		t.Fatal(err)
	}

	transport := &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", socket)
	}}
	t.Cleanup(transport.CloseIdleConnections)
	httpClient := &http.Client{Transport: transport, Timeout: 5 * time.Second}
	request := func(method, path string, body io.Reader, headers map[string]string, want int) *http.Response {
		t.Helper()
		req, err := http.NewRequestWithContext(ctx, method, "http://photos"+path, body)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set(serviceproxy.SessionHeader, receiptToken)
		req.Header.Set("Tus-Resumable", "1.0.0")
		for key, value := range headers {
			req.Header.Set(key, value)
		}
		response, err := httpClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = response.Body.Close() })
		if response.StatusCode != want {
			data, _ := io.ReadAll(response.Body)
			t.Fatalf("%s %s = %d, want %d: %s", method, path, response.StatusCode, want, data)
		}
		return response
	}
	var libraries struct{ Items []photos.Library }
	if err := json.NewDecoder(request(http.MethodGet, photosapi.PathPrefix+"/libraries", nil, nil, http.StatusOK).Body).Decode(&libraries); err != nil {
		t.Fatal(err)
	}
	library := slices.IndexFunc(libraries.Items, func(lib photos.Library) bool { return lib.OwnerUserID == receiptOwner })
	if library < 0 {
		t.Fatal("personal library not found")
	}
	var metadata []string
	for key, value := range map[string]string{
		"filename": file.Name, "libraryId": libraries.Items[library].ID, "lastModified": strconv.FormatInt(modified.UnixMilli(), 10),
		photosapi.VenusProjectUploadMetadata: work.ID,
	} {
		metadata = append(metadata, key+" "+base64.StdEncoding.EncodeToString([]byte(value)))
	}
	begin := request(http.MethodPost, photosapi.UploadsPath, nil, map[string]string{
		"Upload-Length": strconv.FormatInt(file.Size, 10), "Upload-Metadata": strings.Join(metadata, ","),
	}, http.StatusCreated)
	uploadPath := begin.Header.Get("Location")
	request(http.MethodPatch, uploadPath, bytes.NewReader(content), map[string]string{
		"Content-Type": "application/offset+octet-stream", "Upload-Offset": "0",
	}, http.StatusNoContent)
	var status photos.UploadStatus
	receiptWaitFor(t, func() bool {
		res := request(http.MethodGet, uploadPath, nil, nil, http.StatusOK)
		defer func() { _ = res.Body.Close() }()
		if err := json.NewDecoder(res.Body).Decode(&status); err != nil || status.State == photos.UploadFailed {
			t.Fatalf("upload status = %+v, %v", status, err)
		}
		return status.State == photos.UploadDone
	})
	if _, err := store.AddVenusAsset(ctx, receiptOwner, receiptToken, work.ID, "attach", status.AssetID, work.Files[0].ID); err != nil {
		t.Fatal(err)
	}

	var output bytes.Buffer
	if err := app.WriteCSV(ctx, root, "events", &output); err != nil {
		t.Fatal(err)
	}
	rows, err := csv.NewReader(strings.NewReader(strings.TrimPrefix(output.String(), "\ufeff"))).ReadAll()
	if err != nil || len(rows) == 0 {
		t.Fatalf("CSV = %v, %v", rows, err)
	}
	event, source, size := slices.Index(rows[0], "name"), slices.Index(rows[0], "data.transferSource"), slices.Index(rows[0], "data.bytes")
	if event < 0 || source < 0 || size < 0 {
		t.Fatalf("missing upload receipt columns: %v", rows[0])
	}
	for _, row := range rows[1:] {
		if row[event] == "upload.file" && row[source] == "tus" && row[size] == strconv.FormatInt(file.Size, 10) {
			return
		}
	}
	t.Fatalf("no upload.file event with the tus receipt: %s", &output)
}
