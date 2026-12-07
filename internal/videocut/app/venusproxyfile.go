package app

import (
	"errors"
	"fmt"
	"io"

	"github.com/Eyevinn/mp4ff/mp4"
)

// Rewriting a proxy (#935, docs/architecture/venus-preview-proxy.md, 决策
// 5, 收完后整理成普通 MP4): the FFmpeg Worker sends a fragmented MP4, an
// empty moov and then a moof and mdat a second; the page plays a plain MP4
// whose index comes first, as #841 measured. Eyevinn's mp4ff, chosen in
// #933, does the rewrite (mp4.Defragment): the samples are copied as they
// are, nothing is decoded or encoded again. The worker's output comes from
// a member's upload, so it is read as untrusted: anything mp4ff cannot
// read or rewrite, a panic too, is errProxyFlatten, and the proxy fails as
// unreadable.

// errProxyFlatten: the fragmented MP4 cannot be rewritten.
var errProxyFlatten = errors.New("the proxy cannot be rewritten as a plain MP4")

// flattenProxy rewrites the fragmented MP4 in, a proxy of one video track,
// as a plain MP4 out, its moov before its mdat. An error writing out is
// out's own, so that no room is told from a proxy that cannot be read;
// any other is errProxyFlatten.
func flattenProxy(in io.ReadSeeker, out io.Writer) (err error) {
	written := &writeErr{w: out}
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("%w: %v", errProxyFlatten, r)
		}
		if written.err != nil {
			err = written.err
		}
	}()
	if _, err := in.Seek(0, io.SeekStart); err != nil {
		return err
	}
	file, err := mp4.DecodeFile(in, mp4.WithDecodeMode(mp4.DecModeLazyMdat))
	if err != nil {
		return fmt.Errorf("%w: %w", errProxyFlatten, err)
	}
	if file.Init == nil || file.Init.Moov == nil || len(file.Init.Moov.Traks) != 1 || len(file.Segments) == 0 {
		return fmt.Errorf("%w: not a fragmented MP4 of one track", errProxyFlatten)
	}
	if err := mp4.Defragment(file, in, written); err != nil {
		return fmt.Errorf("%w: %w", errProxyFlatten, err)
	}
	return nil
}

// writeErr is w keeping the first error a write came to.
type writeErr struct {
	w   io.Writer
	err error
}

func (w *writeErr) Write(p []byte) (int, error) {
	n, err := w.w.Write(p)
	if err != nil && w.err == nil {
		w.err = err
	}
	return n, err
}
