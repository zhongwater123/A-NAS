package photoservice

import (
	"context"
	"errors"
	"fmt"
	"net"
	"os"
	"sync"
	"time"

	"github.com/zhongwater123/A-NAS/internal/photos"
	"github.com/zhongwater123/A-NAS/internal/unixmsg"
)

// The photo service receives only read-only descriptors (ADR 0011). This
// reverse connection carries neither a client-supplied path nor a session.
// The Product Service independently checks the member's selection and ACL.
// Its errors are as photos.Service.SetNASOpener has them.
type NASOpener func(context.Context, photos.NASSource) (*os.File, error)

const (
	nasRequestLimit = 8 << 10
	nasTimeout      = 15 * time.Second
)

// nasReply says whether the descriptor is beside it and, when not, whether
// the file is missing: gone, changed or not the member's to read. Neither is
// a file that cannot be opened now, as no answer at all is.
type nasReply struct {
	Available bool `json:"available"`
	Missing   bool `json:"missing,omitempty"`
}

func RemoteNASOpener(socket string) NASOpener {
	return func(ctx context.Context, source photos.NASSource) (*os.File, error) {
		ctx, cancel := context.WithTimeout(ctx, nasTimeout)
		defer cancel()
		conn, err := (&net.Dialer{}).DialContext(ctx, "unix", socket)
		if err != nil {
			return nil, fmt.Errorf("%w: %w", photos.ErrOriginalUnavailable, err)
		}
		defer conn.Close()
		stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
		defer stop()
		unixConn := conn.(*net.UnixConn)
		if err := unixmsg.Write(unixConn, source, nil, nasRequestLimit); err != nil {
			return nil, fmt.Errorf("%w: %w", photos.ErrOriginalUnavailable, err)
		}
		var reply nasReply
		file, err := unixmsg.Read(unixConn, &reply, nasRequestLimit)
		if err != nil || !reply.Available || file == nil {
			if file != nil {
				_ = file.Close()
			}
			if err == nil && reply.Missing {
				return nil, photos.ErrNotFound
			}
			return nil, errors.Join(photos.ErrOriginalUnavailable, err)
		}
		return file, nil
	}
}

// ServeNASFiles runs in anas-api. The socket inherits the photo group
// from the product-owned setgid runtime directory. The kernel-reported
// peer must also be the photo service itself, not another group member.
func ServeNASFiles(ctx context.Context, socket string, uid int, open NASOpener) (func(), error) {
	listener, err := listen(socket, 0660)
	if err != nil {
		return nil, err
	}
	slots := make(chan struct{}, 16)
	done := make(chan struct{})
	var active sync.WaitGroup
	go func() {
		defer close(done)
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			peer, ok := peerUID(conn)
			if !ok || peer != uid {
				_ = conn.Close()
				continue
			}
			select {
			case slots <- struct{}{}:
				active.Go(func() {
					defer func() { <-slots }()
					defer conn.Close()
					ctx, cancel := context.WithTimeout(ctx, nasTimeout)
					defer cancel()
					stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
					defer stop()
					serveNASFile(ctx, conn.(*net.UnixConn), open)
				})
			default:
				_ = conn.Close()
			}
		}
	}()
	return func() {
		_ = listener.Close()
		<-done
		active.Wait()
	}, nil
}

func serveNASFile(ctx context.Context, conn *net.UnixConn, open NASOpener) {
	var source photos.NASSource
	inbound, err := unixmsg.Read(conn, &source, nasRequestLimit)
	if inbound != nil {
		_ = inbound.Close()
		return
	}
	if err != nil {
		return
	}
	file, err := open(ctx, source)
	if file != nil {
		defer func(f *os.File) { _ = f.Close() }(file)
	}
	if err != nil {
		file = nil
	}
	_ = unixmsg.Write(conn, nasReply{Available: file != nil, Missing: errors.Is(err, photos.ErrNotFound)}, file, nasRequestLimit)
}
