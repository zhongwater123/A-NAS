package app

import (
	"context"
	"encoding/json"
	"maps"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
	"github.com/zhongwater123/A-NAS/internal/videocutcompute"
)

// The words of a Venus film's footage. A film is made from its videos'
// pictures, before the photo library describes them, so its catalog has no
// words (readVideoAnalysis). What asks for them, a search or a question about
// a shot, reads them from the photo library once they are there; the film is
// not made again, and nothing is kept of them but in memory.

const (
	// footageWordsWait is how long a search or a question reads
	// descriptions: a search has 8 seconds in all. What is read stays read,
	// so the next one goes on from there.
	footageWordsWait = 3 * time.Second
	// footageWordsVideos is how many videos' words are kept: two of the
	// largest projects.
	footageWordsVideos = 400
)

// footageKey is the video, its content and the cards its words are of.
type footageKey struct{ asset, object, cards string }

// footageWords keeps the words read of videos, by card index, each card's as
// a CatalogCard's Answer. The zero value is ready to use.
type footageWords struct {
	mu     sync.Mutex
	videos map[footageKey]map[int]json.RawMessage
}

func (w *footageWords) get(key footageKey) (map[int]json.RawMessage, bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	words, ok := w.videos[key]
	return words, ok
}

func (w *footageWords) keep(key footageKey, words map[int]json.RawMessage) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.videos == nil || len(w.videos) >= footageWordsVideos {
		w.videos = map[footageKey]map[int]json.RawMessage{}
	}
	w.videos[key] = words
}

// describeFootage is in's cards, those of the videos ready takes with the
// photo library's descriptions where in has none. What cannot be read, or not
// in time, stays without: a search then goes by the pictures.
func (s *Store) describeFootage(ctx context.Context, grantID string, in domain.VenusFillInput, videos []videoHead, ready func(videoHead) bool) map[string]videocutcompute.CatalogCard {
	silent := map[string][]string{}
	for _, id := range in.Catalog {
		if card, ok := in.Cards[id]; ok && len(card.Answer) == 0 {
			silent[card.Video] = append(silent[card.Video], id)
		}
	}
	if len(silent) == 0 || s.grants == nil || grantID == "" {
		return in.Cards
	}
	ctx, cancel := context.WithTimeout(ctx, footageWordsWait)
	defer cancel()
	cards := maps.Clone(in.Cards)
	for _, video := range videos {
		ids := silent[video.AssetID]
		if len(ids) == 0 || !ready(video) {
			continue
		}
		words, ok := s.videoWords(ctx, grantID, video)
		if !ok {
			continue
		}
		for _, id := range ids {
			card := cards[id]
			index, err := strconv.Atoi(id[strings.LastIndex(id, "-")+1:])
			if answer, ok := words[index]; ok && err == nil {
				card.Answer = answer
				cards[id] = card
			}
		}
	}
	return cards
}

// videoWords are the descriptions of the video's cards, by index, each with
// as many beats as the film's catalog gives the card; false while they are
// not there.
func (s *Store) videoWords(ctx context.Context, grantID string, video videoHead) (map[int]json.RawMessage, bool) {
	key := footageKey{asset: video.AssetID, object: video.ObjectID, cards: video.CardsIdentity}
	if words, ok := s.words.get(key); ok {
		return words, true
	}
	if ctx.Err() != nil {
		return nil, false
	}
	analysis, _, err := s.grants.Analysis(ctx, grantID, video.AssetID)
	if err != nil {
		s.logger.InfoContext(ctx, "a video's descriptions could not be read", "asset", video.AssetID, "error", err)
		return nil, false
	}
	// Cards cut again since are not those of the film.
	if analysis.ObjectID != video.ObjectID || analysis.CardsIdentity != video.CardsIdentity || !allDone(analysis.Described) {
		return nil, false
	}
	described := cardDescriptions(analysis)
	words := map[int]json.RawMessage{}
	for _, card := range analysis.CardList {
		if answer, ok := described[card.Index]; ok {
			if words[card.Index], err = byBeats(answer, card.BeatFrames()); err != nil {
				s.logger.WarnContext(ctx, "a card's description cannot be read", "asset", video.AssetID, "card", card.Index, "error", err)
				delete(words, card.Index)
			}
		}
	}
	s.words.keep(key, words)
	return words, true
}

// byBeats is a card's description with a beat for each of the card's own,
// whose first key frames are at frames: the one that holds that key frame.
// The library describes a card of many key frames from some of them, so one
// of the card's beats may have none, which then says nothing.
func byBeats(description json.RawMessage, frames []int) (json.RawMessage, error) {
	var answer struct {
		cardAbout
		Beats []struct {
			beatAbout
			Frames []int `json:"frames"`
		} `json:"beats"`
	}
	if err := json.Unmarshal(description, &answer); err != nil {
		return nil, err
	}
	about := cardAbout{Summary: answer.Summary, Scene: answer.Scene, Beats: make([]beatAbout, len(frames))}
	for n, frame := range frames {
		for _, beat := range answer.Beats {
			if k := len(beat.Frames); k > 0 && beat.Frames[0] <= frame+1 && frame+1 <= beat.Frames[k-1] {
				about.Beats[n] = beat.beatAbout
				break
			}
		}
	}
	return json.Marshal(about)
}
