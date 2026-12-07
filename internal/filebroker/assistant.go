package filebroker

import (
	"context"
	"fmt"
	"net"
	"sync"

	"github.com/zhongwater123/A-NAS/internal/filebroker/wire"

	"github.com/zhongwater123/A-NAS/internal/accountid"
)

// AssistantConn is a connection to the signed-in member's assistant, handed
// out by the File Broker. It stops working when the member's session does.
type AssistantConn struct {
	net.Conn
	// Username is the member the broker found behind the session.
	Username string
	// Token is an access token of Hermes's own login to the instance.
	Token   string
	control *net.UnixConn
	close   sync.Once
}

// ConnectAssistant asks the File Broker for a connection to the assistant of
// the member signed in on the context's session. fresh asks for a new login,
// when the instance refused the last token.
func (c *Client) ConnectAssistant(ctx context.Context, fresh bool) (*AssistantConn, error) {
	return c.connectAssistant(ctx, "", fresh)
}

// ConnectAssistantPlan is ConnectAssistant to the member's planning
// instance, which the film page's assistant asks (#887 12e): by the same
// session and the same rules.
func (c *Client) ConnectAssistantPlan(ctx context.Context, fresh bool) (*AssistantConn, error) {
	return c.connectAssistant(ctx, wire.AssistantPlanChannel, fresh)
}

func (c *Client) connectAssistant(ctx context.Context, channel string, fresh bool) (*AssistantConn, error) {
	token := accountid.SessionToken(ctx)
	if token == "" {
		return nil, fmt.Errorf("%w: no session for the assistant", wire.ErrUnavailable)
	}
	var dialer net.Dialer
	connection, err := dialer.DialContext(ctx, "unix", c.socket)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", wire.ErrUnavailable, err)
	}
	control := connection.(*net.UnixConn)
	stop := context.AfterFunc(ctx, func() { _ = control.Close() })
	defer stop()
	if err := wire.WriteMessage(control, wire.Request{Token: token, Op: wire.OpAssistant, Fresh: fresh, Channel: channel}, nil); err != nil {
		_ = control.Close()
		return nil, fmt.Errorf("%w: %v", wire.ErrUnavailable, err)
	}
	var result wire.Response
	file, err := wire.ReadMessage(control, &result)
	if err == nil && result.Error != nil {
		err = result.Error
	}
	if err == nil && (file == nil || result.Assistant == nil) {
		err = fmt.Errorf("%w: no assistant connection returned", wire.ErrUnavailable)
	}
	if err != nil {
		wire.CloseFile(file)
		_ = control.Close()
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, err
	}
	instance, err := net.FileConn(file)
	wire.CloseFile(file)
	if err != nil {
		_ = control.Close()
		return nil, fmt.Errorf("%w: %v", wire.ErrUnavailable, err)
	}
	assistant := &AssistantConn{Conn: instance, Username: result.Assistant.Username, Token: result.Assistant.Token, control: control}
	go assistant.watch()
	return assistant, nil
}

// RunAssistantTask asks the File Broker to run one of the scheduled tasks of
// the member signed in on the context's session now: the broker notes it and
// starts a round of the member's tasks, which runs it (#469). It returns once
// the round was asked for, not when the task ended.
func (c *Client) RunAssistantTask(ctx context.Context, task string) error {
	_, file, err := c.call(ctx, wire.Request{Op: wire.OpAssistantRun, Task: task})
	wire.CloseFile(file)
	return err
}

// RegisterAssistantPlan registers a planning grant for the member signed in
// on the context's session (docs/architecture/videocut-center.md, 规划授权):
// for seven days, root's planner may hand up to five rounds of the montage
// center's planning to their planning instance
// (docs/architecture/videocut-planning-session.md). It answers wire.PlanRegistered, or why there is no
// VNAS to plan with; an error is a failure to register, worth trying later.
func (c *Client) RegisterAssistantPlan(ctx context.Context) (string, error) {
	response, file, err := c.call(ctx, wire.Request{Op: wire.OpAssistantPlan})
	wire.CloseFile(file)
	return response.Plan, err
}

// watch closes the connection when the broker ends it or goes away. The
// broker cuts the connection itself; this only releases it promptly.
func (a *AssistantConn) watch() {
	var result wire.Response
	file, _ := wire.ReadMessage(a.control, &result)
	wire.CloseFile(file)
	_ = a.Close()
}

// Close closes the connection and lets the broker forget it.
func (a *AssistantConn) Close() error {
	var err error
	a.close.Do(func() {
		err = a.Conn.Close()
		_ = a.control.Close()
	})
	return err
}
