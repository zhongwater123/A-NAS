package cloakapi

import (
	"errors"
	"net/http"
	"strings"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/cloak"
	"github.com/zhongwater123/A-NAS/internal/httpjson"
)

// NoticesPath lists what waits for the member that the desktop has not told
// them; NoticesSeenPath records that it did (docs/architecture/cloak.md#桌面提示).
const (
	NoticesPath     = "/api/v1/cloak/notices"
	NoticesSeenPath = "/api/v1/cloak/notices/seen"
)

type noticesView struct {
	Items []cloak.Notice `json:"items"`
}

func (a *API) notices(w http.ResponseWriter, r *http.Request, session accounts.Session) {
	items, err := a.service.Notices(session.User.Username)
	if err != nil {
		a.failed(w, r, "cloak notices failed", err)
		return
	}
	httpjson.Write(w, http.StatusOK, noticesView{Items: items})
}

func (a *API) markNoticesSeen(w http.ResponseWriter, r *http.Request, session accounts.Session) {
	var body struct {
		Keys []string `json:"keys"`
	}
	// 200 keys of up to 200 bytes, with their quotes and commas.
	if !httpjson.Read(w, r, 48<<10, &body) {
		return
	}
	err := a.service.MarkNoticesSeen(session.User.Username, body.Keys)
	if errors.Is(err, cloak.ErrInvalid) {
		httpjson.WriteError(w, http.StatusUnprocessableEntity, "invalid_notice_keys", strings.TrimPrefix(err.Error(), cloak.ErrInvalid.Error()+": "))
		return
	}
	if err != nil {
		a.failed(w, r, "cloak notices failed", err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
