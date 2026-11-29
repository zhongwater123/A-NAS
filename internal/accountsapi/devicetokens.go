package accountsapi

import (
	"context"
	"errors"
	"log/slog"
	"net/http"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/apiroute"
	"github.com/zhongwater123/A-NAS/internal/httpjson"
)

// DeviceState is what one e-ink screen last reported and when it should ask
// again (ADR 0041 decision 5). The Product Service keeps it in device.db; the
// settings page shows the battery and 该来没来 from it, never the screen.
type DeviceState struct {
	Battery     int    `json:"battery"`
	Millivolts  int    `json:"millivolts,omitempty"`
	Charging    bool   `json:"charging"`
	USB         bool   `json:"usb"`
	RSSI        int    `json:"rssi,omitempty"`
	Firmware    string `json:"firmware,omitempty"`
	LastSeenAt  string `json:"lastSeenAt,omitempty"`
	NextAt      string `json:"nextAt,omitempty"`
	LastFailure string `json:"lastFailure,omitempty"`
	Wake        string `json:"wake,omitempty"`
	Reset       string `json:"reset,omitempty"`
	AwakeMS     int64  `json:"awakeMs,omitempty"`
}

// DeviceStateReader supplies the runtime state of one screen. The Product
// Service wires it to its device store; nil leaves the states out.
type DeviceStateReader interface {
	DeviceState(ctx context.Context, tokenID string) (DeviceState, bool, error)
}

// DeviceTokens lets an administrator register, list, rename and revoke the
// e-ink screens of the whole family (ADR 0041). There is no per-user list: a
// screen is not bound to any account.
type DeviceTokens struct {
	accounts *accounts.Service
	states   DeviceStateReader
	logger   *slog.Logger
}

// NewDeviceTokens serves the family's device tokens from service. states, when
// set, adds what each screen last reported to the list.
func NewDeviceTokens(service *accounts.Service, states DeviceStateReader, logger *slog.Logger) *DeviceTokens {
	return &DeviceTokens{accounts: service, states: states, logger: logger}
}

// DeviceTokensPath is where an administrator manages device tokens.
//
//nolint:gosec // G101: a route, not a credential.
const DeviceTokensPath = "/api/v1/device-tokens"

func (d *DeviceTokens) Routes() []apiroute.Route {
	return []apiroute.Route{
		{Method: http.MethodGet, Pattern: DeviceTokensPath, Posture: apiroute.Admin, Handler: d.list},
		{Method: http.MethodPost, Pattern: DeviceTokensPath, Posture: apiroute.Admin, Handler: d.create},
		{Method: http.MethodPatch, Pattern: DeviceTokensPath + "/{tokenID}", Posture: apiroute.Admin, Handler: d.rename},
		{Method: http.MethodDelete, Pattern: DeviceTokensPath + "/{tokenID}", Posture: apiroute.Admin, Handler: d.revoke},
	}
}

// deviceTokenView is a token with what its screen last reported, when the
// product has a record of the screen.
type deviceTokenView struct {
	accounts.DeviceToken
	State *DeviceState `json:"state,omitempty"`
}

func (d *DeviceTokens) list(w http.ResponseWriter, r *http.Request, session accounts.Session) {
	tokens, err := d.accounts.DeviceTokens(r.Context(), session.User)
	if err != nil {
		d.fail(w, r, err)
		return
	}
	items := make([]deviceTokenView, 0, len(tokens))
	for _, token := range tokens {
		view := deviceTokenView{DeviceToken: token}
		if d.states != nil {
			state, ok, err := d.states.DeviceState(r.Context(), token.ID)
			if err != nil {
				WriteError(w, r, d.logger, err)
				return
			}
			if ok {
				view.State = &state
			}
		}
		items = append(items, view)
	}
	httpjson.Write(w, http.StatusOK, map[string]any{"items": items})
}

func (d *DeviceTokens) create(w http.ResponseWriter, r *http.Request, session accounts.Session) {
	var request struct {
		Name        string `json:"name"`
		PollSeconds int    `json:"pollSeconds"`
	}
	if !httpjson.Read(w, r, 1<<10, &request) {
		return
	}
	if request.PollSeconds == 0 {
		request.PollSeconds = accounts.DefaultDevicePollSeconds
	}
	token, value, err := d.accounts.CreateDeviceToken(r.Context(), session.User, request.Name, request.PollSeconds)
	if err != nil {
		d.fail(w, r, err)
		return
	}
	httpjson.Write(w, http.StatusCreated, map[string]any{"deviceToken": token, "token": value})
}

func (d *DeviceTokens) rename(w http.ResponseWriter, r *http.Request, session accounts.Session) {
	var request struct {
		Name string `json:"name"`
	}
	if !httpjson.Read(w, r, 1<<10, &request) {
		return
	}
	token, err := d.accounts.RenameDeviceToken(r.Context(), session.User, r.PathValue("tokenID"), request.Name)
	if err != nil {
		d.fail(w, r, err)
		return
	}
	httpjson.Write(w, http.StatusOK, map[string]any{"deviceToken": token})
}

func (d *DeviceTokens) revoke(w http.ResponseWriter, r *http.Request, session accounts.Session) {
	if err := d.accounts.RevokeDeviceToken(r.Context(), session.User, r.PathValue("tokenID")); err != nil {
		d.fail(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (d *DeviceTokens) fail(w http.ResponseWriter, r *http.Request, err error) {
	switch {
	case errors.Is(err, accounts.ErrDeviceTokenLimit):
		httpjson.WriteError(w, http.StatusConflict, "device_token_limit", err.Error())
	case errors.Is(err, accounts.ErrDeviceTokenNotFound):
		httpjson.WriteError(w, http.StatusNotFound, "not_found", "the device token was not found")
	default:
		WriteError(w, r, d.logger, err)
	}
}
