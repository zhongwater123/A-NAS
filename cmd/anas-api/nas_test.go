package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/files"
	"github.com/zhongwater123/A-NAS/internal/photos"
	"github.com/zhongwater123/A-NAS/internal/photosapi"
	"github.com/zhongwater123/A-NAS/internal/photoservice"
)

func TestNASSelectionAndDescriptorBridge(t *testing.T) {
	ctx := t.Context()
	root := t.TempDir()
	users, err := accounts.OpenSQLite(filepath.Join(root, "control.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = users.Close() }()
	store, err := files.OpenSQLite(filepath.Join(root, "files.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = store.Close() }()
	members := accounts.NewService(users, &developmentOperations{volume: root}, accounts.Options{})
	const password = "local test password"
	owner, err := members.SetupAdministrator(ctx, "owner", password)
	if err != nil {
		t.Fatal(err)
	}
	other, err := members.CreateMember(ctx, owner, "other", "another local test password")
	if err != nil {
		t.Fatal(err)
	}
	session, err := members.Authenticate(ctx, "owner", password)
	if err != nil {
		t.Fatal(err)
	}
	service := files.NewLocalService(store, root, members, files.Options{DisableCapacityReserve: true, AllowUnverifiedVolume: true})
	bridge := nasFiles{accounts: members, files: service}

	video := func(actor accounts.User) files.Entry {
		spaces, err := members.ListSpaces(ctx, actor)
		if err != nil {
			t.Fatal(err)
		}
		for _, space := range spaces {
			if space.OwnerUserID != actor.ID {
				continue
			}
			entry, err := service.Upload(ctx, actor, space.ID, "", "scene.mp4", bytes.NewBufferString("original"))
			if err != nil {
				t.Fatal(err)
			}
			return entry
		}
		t.Fatal("no private space")
		return files.Entry{}
	}
	source := video(owner)
	selected := photos.NASSource{OwnerID: owner.ID, EntryID: source.ID, Name: source.Name, Size: source.SizeBytes, ModifiedMS: source.ModifiedAt.UnixMilli()}
	// Even a trusted peer cannot invent an approval, including during an
	// administrator's active read-only viewing of someone else's space.
	path := filepath.Join(root, "read.sock")
	stop, err := photoservice.ServeNASFiles(ctx, path, os.Getuid(), bridge.open)
	if err != nil {
		t.Fatal(err)
	}
	defer stop()
	remote := photoservice.RemoteNASOpener(path)
	refuse := func(open photoservice.NASOpener) {
		t.Helper()
		if file, err := open(ctx, selected); err == nil {
			_ = file.Close()
			t.Fatal("opened video without permission")
		}
	}
	refuse(remote)
	register := func(ctx context.Context, entry files.Entry, want int) {
		t.Helper()
		data, err := json.Marshal(photosapi.NASVideoRequest{EntryID: entry.ID, Name: entry.Name, Size: entry.SizeBytes, ModifiedAt: entry.ModifiedAt})
		if err != nil {
			t.Fatal(err)
		}
		handler := bridge.guard(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			body, err := io.ReadAll(r.Body)
			if err != nil || !bytes.Equal(body, data) {
				t.Fatal("body was changed before reaching the independent photo service")
			}
			w.WriteHeader(http.StatusOK)
		}))
		req := httptest.NewRequestWithContext(ctx, http.MethodPost, photosapi.PathPrefix+"/nas-videos", bytes.NewReader(data))
		req.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		if w.Code != want {
			t.Fatalf("selection returned %d, want %d", w.Code, want)
		}
	}
	register(ctx, source, http.StatusUnauthorized)
	signed := accounts.WithSessionToken(ctx, session.Token)
	private := video(other)
	if _, err := members.StartViewing(ctx, owner, other.ID, password, "testing private viewing"); err != nil {
		t.Fatal(err)
	}
	if _, _, err := service.Lookup(signed, owner, private.ID); err != nil {
		t.Fatalf("administrative view is not active: %v", err)
	}
	register(signed, private, http.StatusNotFound)
	register(signed, source, http.StatusOK)
	for _, open := range []photoservice.NASOpener{bridge.open, remote} {
		file, err := open(ctx, selected)
		if err != nil {
			t.Fatal(err)
		}
		data, err := io.ReadAll(file)
		if err != nil || string(data) != "original" {
			t.Fatal("wrong source")
		}
		if _, err := file.Write([]byte("write")); err == nil {
			t.Fatal("writable original")
		}
		_ = file.Close()
	}
	deniedPath := filepath.Join(root, "deny.sock")
	deny, err := photoservice.ServeNASFiles(ctx, deniedPath, os.Getuid()+1, bridge.open)
	if err != nil {
		t.Fatal(err)
	}
	defer deny()
	refuse(photoservice.RemoteNASOpener(deniedPath))
	if err := members.EndSession(ctx, session.Token); err != nil {
		t.Fatal(err)
	}
	refuse(remote)
}
