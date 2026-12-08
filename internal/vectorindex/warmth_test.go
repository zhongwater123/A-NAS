package vectorindex

import (
	"context"
	"net"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/qdrant/go-client/qdrant"
	"google.golang.org/grpc"
	"google.golang.org/grpc/connectivity"
	"google.golang.org/grpc/test/bufconn"
)

// The Unix/Qdrant integration verifies the cold path. Here the connected
// client uses an in-memory gRPC transport so the real gRPC idle timer can be
// driven by synctest without depending on an external process's scheduling.
func TestRepeatedPrepareKeepsTheSameConnectionWarm(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		const idle = time.Minute
		listener := bufconn.Listen(64 * 1024)
		server := grpc.NewServer()
		qdrant.RegisterQdrantServer(server, healthServer{})
		go func() { _ = server.Serve(listener) }()
		t.Cleanup(server.Stop)
		t.Cleanup(func() { _ = listener.Close() })

		var dials atomic.Int32
		rpc, err := qdrant.NewClient(&qdrant.Config{
			Host: "127.0.0.1", PoolSize: 1, KeepAliveTime: -1, SkipCompatibilityCheck: true,
			GrpcOptions: []grpc.DialOption{
				grpc.WithContextDialer(func(ctx context.Context, _ string) (net.Conn, error) {
					dials.Add(1)
					return listener.DialContext(ctx)
				}),
				grpc.WithIdleTimeout(idle),
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		client := New("", Options{})
		client.client.Store(rpc)
		t.Cleanup(func() { _ = client.Close() })
		ctx := t.Context()
		if _, err := rpc.HealthCheck(ctx); err != nil {
			t.Fatal(err)
		}
		synctest.Wait()
		if !client.Warm() || dials.Load() != 1 {
			t.Fatalf("after connecting the fixture: warm=%t, dials=%d", client.Warm(), dials.Load())
		}
		for range 4 {
			time.Sleep(idle / 2)
			synctest.Wait()
			if !client.Warm() || dials.Load() != 1 {
				t.Fatalf("connection did not stay warm between Prepare calls: warm=%t, dials=%d", client.Warm(), dials.Load())
			}
			if err := client.Prepare(ctx); err != nil {
				t.Fatal(err)
			}
		}
		time.Sleep(idle + time.Second)
		synctest.Wait()
		if got := rpc.GetConnection().GetState(); got != connectivity.Idle {
			t.Fatalf("without Prepare the connection should idle, got %v", got)
		}
		if err := client.Prepare(ctx); err != nil {
			t.Fatal(err)
		}
		synctest.Wait()
		if !client.Warm() || dials.Load() != 2 {
			t.Fatalf("after preparing again: warm=%t, dials=%d", client.Warm(), dials.Load())
		}
	})
}

type healthServer struct {
	qdrant.UnimplementedQdrantServer
}

func (healthServer) HealthCheck(context.Context, *qdrant.HealthCheckRequest) (*qdrant.HealthCheckReply, error) {
	return &qdrant.HealthCheckReply{Version: ServerVersion}, nil
}
