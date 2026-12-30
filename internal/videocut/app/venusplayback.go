package app

import (
	"bufio"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
	"time"

	"github.com/go-audio/audio"
	"github.com/go-audio/wav"
	"github.com/google/renameio/v2"

	"github.com/zhongwater123/A-NAS/internal/atomicfile"
	"github.com/zhongwater123/A-NAS/internal/ffmpegworker"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// What the pages play of a song (docs/investigations/
// 2026-12-30-venus-song-seek-in-safari.md). The film page starts the song
// where the film does, and 试听 at its highlight. Safari finds such a place
// in a file that lists none exactly, a FLAC or an MP3 of changing bitrate,
// by a guess that was up to 20 seconds off, while currentTime says it is
// there. So a song that is not in a container every browser seeks exactly in
// is played from a copy: a WAV, whose every sample's place follows from its
// time. The copy holds the samples allin1 read (decodeInto: the same request
// to the FFmpeg Worker), so the beats and cuts found in those are where they
// are heard; no encoder adds its delay to the start.
//
// The copy is made when the song is first listened to, songs imported before
// included, and the request waits for it: a few seconds. A song whose copy
// cannot be made is not played at all, rather than from the wrong place.
// Exporting reads the song's own file (OpenVenusSong).

const (
	// playbackFile is an imported song's copy, beside the song, so that it
	// goes with it (removeUnusedCopies).
	playbackFile = "playback.wav"
	// playbackDir, under the store's root, holds the catalog songs' copies:
	// the catalog's own directory is replaced whole when one is installed.
	playbackDir = "catalog-playback"
	// playbackTimeout bounds a request's wait for a copy, its turn and the
	// making, below what the Product Service waits for an answer
	// (serviceproxy.ResponseHeaderTimeout, 2 minutes).
	playbackTimeout = 100 * time.Second
	// playbacksAtOnce is how many copies are made at once, for all members:
	// two, so that one long song does not hold up the others, and four of the
	// FFmpeg Worker's six slots for streams stay free.
	playbacksAtOnce = 2
	// playbackShort is how many seconds less than the song's length a copy
	// may be without being decoded again (decodePlayback).
	playbackShort = 0.5
	// maxPlaybackSeconds bounds a copy, 160 MiB: an imported song is at most
	// MaxSongSeconds by a length read from its header, which may be wrong.
	maxPlaybackSeconds = 2 * MaxSongSeconds

	playbackChannels = 2
	// playbackFrame is the bytes of a sample of both channels in the copy.
	playbackFrame = playbackChannels * 2
)

// errPlaybackNoRoom: the copy would eat into the room the volume keeps.
var errPlaybackNoRoom = fmt.Errorf("%w: no room for the song's copy to play", domain.ErrMediaUnavailable)

// ListenCatalogSong is OpenCatalogSong for a browser to play.
func (s *Store) ListenCatalogSong(ctx context.Context, id string) (CatalogAudio, error) {
	original, err := s.OpenCatalogSong(id)
	if err != nil {
		return CatalogAudio{}, err
	}
	return s.listen(ctx, original)
}

// ListenVenusSong is OpenVenusSong for a browser to play.
func (s *Store) ListenVenusSong(ctx context.Context, owner, id string) (CatalogAudio, error) {
	original, err := s.OpenVenusSong(ctx, owner, id)
	if err != nil {
		return CatalogAudio{}, err
	}
	return s.listen(ctx, original)
}

// listen is original, or its copy where a browser may not find its place in
// original; then it closes original.
func (s *Store) listen(ctx context.Context, original CatalogAudio) (CatalogAudio, error) {
	contentType, err := seekableType(original.File)
	if err != nil {
		return CatalogAudio{}, errors.Join(err, original.File.Close())
	}
	if contentType != "" {
		original.ContentType = contentType
		return original, nil
	}
	defer func() { _ = original.File.Close() }()
	path := original.playback
	if path == "" {
		if path, err = s.catalogPlayback(original); err != nil {
			return CatalogAudio{}, err
		}
	}
	file, err := os.Open(path)
	if errors.Is(err, os.ErrNotExist) {
		if err = s.makePlayback(ctx, original, path); err == nil {
			file, err = os.Open(path)
		}
		if errors.Is(err, os.ErrNotExist) {
			// The song was replaced meanwhile, and its directory is gone:
			// asked again, the one in its place is played.
			err = fmt.Errorf("%w: %v", domain.ErrMediaUnavailable, err)
		}
	}
	if err != nil {
		return CatalogAudio{}, err
	}
	return CatalogAudio{File: file, ContentType: "audio/wav", Tag: original.Tag + "-playback"}, nil
}

// seekableType is the media type of a file every browser finds its place in
// exactly, as measured, "" for any other: an MP4, which lists where each of
// its samples is, and a WAV. It goes by what the file starts with, as a
// member's file may be named anything.
func seekableType(file *os.File) (string, error) {
	var head [12]byte
	n, err := file.ReadAt(head[:], 0)
	if err != nil && !errors.Is(err, io.EOF) {
		return "", err
	}
	switch {
	case n < len(head):
		return "", nil
	case string(head[4:8]) == "ftyp":
		return "audio/mp4", nil
	case string(head[:4]) == "RIFF" && string(head[8:]) == "WAVE":
		return "audio/wav", nil
	}
	return "", nil
}

// catalogPlayback is where the copy of a catalog's song is: named by the
// file it is made of, so that another installed under the same id gets its
// own.
func (s *Store) catalogPlayback(song CatalogAudio) (string, error) {
	info, err := song.File.Stat()
	if err != nil {
		return "", err
	}
	return filepath.Join(s.root, playbackDir, catalogPlaybackName(song.Tag, info)), nil
}

func catalogPlaybackName(tag string, info os.FileInfo) string {
	return fmt.Sprintf("%s-%d-%d.wav", tag, info.Size(), info.ModTime().UnixNano())
}

// makePlayback makes the copy of song at path. Requests for the same copy
// wait for the one being made, and those for others for their turn: one that
// leaves before its turn makes none. Once begun, a copy is made whole though
// its browser leaves, as one does and asks again.
func (s *Store) makePlayback(ctx context.Context, song CatalogAudio, path string) error {
	deadline := time.Now().Add(playbackTimeout)
	release, err := s.playbackTurn(ctx, deadline, path)
	if release == nil {
		return err
	}
	done := make(chan error, 1)
	if !s.soon(func(ctx context.Context) {
		defer release()
		ctx, cancel := context.WithDeadline(ctx, deadline)
		defer cancel()
		done <- s.writePlayback(ctx, song, path)
	}) {
		release()
		return fmt.Errorf("%w: the store is closing", domain.ErrMediaUnavailable)
	}
	select {
	case <-ctx.Done():
		return ctx.Err()
	case err := <-done:
		return err
	}
}

// playbackTurn waits until the copy at path may be made, and answers what
// ends the turn; nil without an error when it has been made meanwhile.
func (s *Store) playbackTurn(ctx context.Context, deadline time.Time, path string) (func(), error) {
	waiting, cancel := context.WithDeadline(ctx, deadline)
	defer cancel()
	late := func(err error) error {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return fmt.Errorf("%w: other songs' copies are being made: %v", domain.ErrMediaUnavailable, err)
	}
	unlock, err := s.playbacks.Lock(waiting, path)
	if err != nil {
		return nil, late(err)
	}
	if _, err := os.Stat(path); err == nil {
		unlock()
		return nil, nil
	}
	if err := s.playbackTurns.Acquire(waiting, 1); err != nil {
		unlock()
		return nil, late(err)
	}
	return func() { s.playbackTurns.Release(1); unlock() }, nil
}

func (s *Store) writePlayback(ctx context.Context, song CatalogAudio, path string) error {
	if s.media == nil {
		return domain.ErrMediaUnavailable
	}
	// As other music being played: someone waits to hear it, so not as an
	// analysis, which decodes alike in the Background and may wait minutes for
	// a proxy; nor as Interactive, which could take the slots kept for
	// previews.
	ctx = ffmpegworker.WithPriority(ctx, ffmpegworker.Streaming)
	// Its own descriptor: the request's is closed when its browser leaves.
	source, err := os.Open(song.File.Name())
	if err != nil {
		return err
	}
	defer func() { _ = source.Close() }()
	dir := filepath.Dir(path)
	if filepath.Base(dir) == playbackDir {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return err
		}
	}
	bytes := int64(min(song.seconds, float64(s.maxPlayback))*domain.StereoRate) * playbackFrame
	if ok, err := s.admits(dir, bytes); err != nil {
		return err
	} else if !ok {
		return errPlaybackNoRoom
	}
	started := s.now()
	frames, err := s.decodePlayback(ctx, source, path, song.seconds)
	if noSpace(err) {
		return fmt.Errorf("%w: %v", errPlaybackNoRoom, err)
	}
	if err != nil {
		return err
	}
	s.logger.InfoContext(ctx, "made a song's copy to play", "song", song.Tag, "seconds", float64(frames)/domain.StereoRate,
		"took", s.now().Sub(started).Round(time.Millisecond).String())
	return nil
}

// decodePlayback decodes source, some seconds long, into a WAV at path, in
// place once it is whole, and answers its frames. The Worker's samples end
// the same way whether the song did or the decoding broke off, so a copy
// shorter than the song's length is kept only when decoding it again ends at
// the same sample: the length of an MP3 without a Xing header is an estimate,
// 304 seconds for one of 240 as measured.
func (s *Store) decodePlayback(ctx context.Context, source *os.File, path string, seconds float64) (int, error) {
	before := -1
	for range 3 {
		// As the demo catalog's songs (writeDemoWAV): made again when lost.
		pending, err := renameio.NewPendingFile(path, renameio.WithTempDir(filepath.Dir(path)), renameio.WithStaticPermissions(0o600))
		if err != nil {
			return 0, err
		}
		frames, err := s.decodeWAV(ctx, source, pending)
		if err == nil && (float64(frames)/domain.StereoRate >= seconds-playbackShort || frames == before) {
			err = pending.CloseAtomicallyReplace()
			return frames, errors.Join(err, pending.Cleanup())
		}
		if err = errors.Join(err, pending.Cleanup()); err != nil {
			return 0, err
		}
		before = frames
	}
	return 0, fmt.Errorf("%w: decoding the song broke off", domain.ErrMediaUnavailable)
}

// decodeWAV writes the samples of source to out as a 16-bit WAV, and
// answers how many frames they are.
func (s *Store) decodeWAV(ctx context.Context, source *os.File, out io.WriteSeeker) (int, error) {
	stream, err := s.media.Audio(ctx, source, ffmpegworker.AudioRequest{PCM: true, Bits: 32, Channels: playbackChannels, SampleRate: domain.StereoRate})
	if err != nil {
		return 0, decodingError(err)
	}
	defer func() { _ = stream.Close() }()
	encoder := wav.NewEncoder(out, domain.StereoRate, 16, playbackChannels, 1)
	format := &audio.Format{NumChannels: playbackChannels, SampleRate: domain.StereoRate}
	raw := make([]byte, 64<<10)
	samples := make([]int, 0, len(raw)/4)
	reader, frames := bufio.NewReaderSize(stream, len(raw)), 0
	for {
		n, err := io.ReadFull(reader, raw)
		if err != nil && !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrUnexpectedEOF) {
			return 0, decodingError(err)
		}
		samples = samples[:0]
		// A frame cut in half is the end of a decoding that broke off.
		for at := 0; at+4*playbackChannels <= n; at += 4 * playbackChannels {
			for channel := range playbackChannels {
				samples = append(samples, sample16(math.Float32frombits(binary.LittleEndian.Uint32(raw[at+4*channel:]))))
			}
		}
		if frames += len(samples) / playbackChannels; frames > s.maxPlayback*domain.StereoRate {
			return 0, fmt.Errorf("%w: it is longer than a song", domain.ErrNotAudio)
		}
		if len(samples) > 0 {
			if err := encoder.Write(&audio.IntBuffer{Format: format, Data: samples, SourceBitDepth: 16}); err != nil {
				return 0, err
			}
		}
		if err != nil {
			break
		}
	}
	if ctx.Err() != nil {
		return 0, decodingError(ctx.Err())
	}
	if frames == 0 {
		return 0, fmt.Errorf("%w: it has no samples", domain.ErrNotAudio)
	}
	return frames, encoder.Close()
}

// sample16 is a sample as 16 bits, as FFmpeg makes it: a lossy song's may go
// past full scale.
func sample16(sample float32) int {
	if math.IsNaN(float64(sample)) {
		return 0
	}
	return int(min(max(math.RoundToEven(float64(sample)*(1<<15)), math.MinInt16), math.MaxInt16))
}

// tidyPlayback, as the service starts, removes the copies of catalog songs
// no longer installed, and what a stop left half written.
func (s *Store) tidyPlayback() error {
	current := map[string]bool{}
	if s.catalog != nil {
		for _, song := range s.catalog.Catalog().Songs {
			audio, err := s.OpenCatalogSong(song.ID)
			if err != nil {
				continue
			}
			path, err := s.catalogPlayback(audio)
			_ = audio.File.Close()
			if err == nil {
				current[filepath.Base(path)] = true
			}
		}
	}
	var errs []error
	remove := func(dir string, unwanted func(name string) bool) {
		entries, err := os.ReadDir(dir)
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			errs = append(errs, err)
		}
		for _, entry := range entries {
			if unwanted(entry.Name()) {
				errs = append(errs, os.Remove(filepath.Join(dir, entry.Name())))
			}
		}
	}
	remove(filepath.Join(s.root, playbackDir), func(name string) bool { return !current[name] })
	songs, err := os.ReadDir(s.songsRoot())
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		errs = append(errs, err)
	}
	for _, song := range songs {
		if validDigest(song.Name()) {
			remove(filepath.Join(s.songsRoot(), song.Name()), atomicfile.IsTemporary)
		}
	}
	return errors.Join(errs...)
}
