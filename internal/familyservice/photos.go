// Package familyservice runs 家庭中心 as its own service and identity
// (ADR 0029): it alone holds the family store on the data volume, confirms
// every session with the Host Agent, and asks the photo service, with the
// reader's session, which channel photos that reader can see and which of
// them make a baby's memory, and, for the e-ink screens, what the public
// screens show of the memories.
package familyservice

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/family"
	"github.com/zhongwater123/A-NAS/internal/photos"
	"github.com/zhongwater123/A-NAS/internal/photosapi"
)

// Photos asks the photo API, reached through photoAPI, about channel photos.
// On a NAS photoAPI forwards to the photo service's socket; development
// passes the photo API it serves in process. Either way the request carries
// only the reader's session (serviceproxy.SessionHeader), so the photo
// service answers by its own Policy.
type Photos struct {
	API http.Handler
}

// Lookup implements family.Photos.
func (p Photos) Lookup(ctx context.Context, actor family.Actor, ids []string) (map[string]family.Photo, error) {
	body, err := json.Marshal(photosapi.LookupRequest{IDs: ids})
	if err != nil {
		return nil, err
	}
	ctx = accounts.WithSessionToken(ctx, actor.Session)
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, photosapi.LookupPath, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	request.Header.Set("Content-Type", "application/json")
	response := newBuffer()
	p.API.ServeHTTP(response, request)
	if response.status != http.StatusOK {
		return nil, fmt.Errorf("photo lookup answered %d", response.status)
	}
	items, err := photosapi.DecodeLookup(&response.body)
	if err != nil {
		return nil, err
	}
	found := make(map[string]family.Photo, len(items))
	for _, item := range items {
		found[item.Asset.ID] = family.Photo{ID: item.Asset.ID, TakenAt: item.Asset.TakenAt, ImportedAt: item.Asset.ImportedAt,
			Video: item.Asset.Video != nil, Shared: item.Shared}
	}
	return found, nil
}

// SelectSpan implements family.Photos, with the reader's session like
// Lookup.
func (p Photos) SelectSpan(ctx context.Context, actor family.Actor, ids []string, from, to time.Time) (*family.SpanPicks, error) {
	body, err := json.Marshal(photos.SpanRequest{AssetIDs: ids, From: from.Format(time.DateOnly), To: to.Format(time.DateOnly)})
	if err != nil {
		return nil, err
	}
	ctx = accounts.WithSessionToken(ctx, actor.Session)
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, photosapi.SelectSpanPath, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	request.Header.Set("Content-Type", "application/json")
	response := newBuffer()
	p.API.ServeHTTP(response, request)
	if response.status != http.StatusOK {
		return nil, fmt.Errorf("the memory span answered %d", response.status)
	}
	answer, err := photosapi.DecodeSelectSpan(&response.body)
	switch {
	case err != nil:
		return nil, err
	case answer.Off:
		return nil, family.ErrMemoriesOff
	case answer.Memory == nil:
		return nil, nil
	}
	return &family.SpanPicks{Picks: answer.Memory.Picks, CoverID: answer.Memory.CoverID}, nil
}

// ScreenMemory implements family.Photos. The request carries no session:
// the photo service lets only the family service's process ask
// (photosapi.ScreenMemoryPath).
func (p Photos) ScreenMemory(ctx context.Context) (*family.ScreenMemory, error) {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, photosapi.ScreenMemoryPath, nil)
	if err != nil {
		return nil, err
	}
	response := newBuffer()
	p.API.ServeHTTP(response, request)
	if response.status != http.StatusOK {
		return nil, fmt.Errorf("the screens' memory answered %d", response.status)
	}
	memory, err := photosapi.DecodeScreenMemory(&response.body)
	if err != nil || memory == nil {
		return nil, err
	}
	return &family.ScreenMemory{Key: memory.Key, Title: memory.Title, Why: memory.Why, CoverID: memory.CoverID,
		Photos: memory.Photos, Cover: memory.Cover}, nil
}

// buffer collects a response served in process.
type buffer struct {
	header http.Header
	status int
	body   bytes.Buffer
}

func newBuffer() *buffer { return &buffer{header: http.Header{}, status: http.StatusOK} }

func (b *buffer) Header() http.Header         { return b.header }
func (b *buffer) Write(p []byte) (int, error) { return b.body.Write(p) }
func (b *buffer) WriteHeader(status int)      { b.status = status }
