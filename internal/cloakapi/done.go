package cloakapi

import (
	"net/http"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/cloak"
	"github.com/zhongwater123/A-NAS/internal/httpjson"
)

// DonePath records what the member did themselves about a broker: clicked
// its link, filed its form, sent it more papers, or decided not to. It is
// the member's own word in their own session, so no card is needed.
const DonePath = "/api/v1/cloak/profiles/{profileID}/done"

type doneFields struct {
	Broker string `json:"broker"`
	What   string `json:"what"`
	Note   string `json:"note"`
}

func (a *API) markDone(w http.ResponseWriter, r *http.Request, session accounts.Session) {
	var fields doneFields
	if !httpjson.Read(w, r, 8<<10, &fields) {
		return
	}
	v, err := a.service.MarkDone(session.User.Username, r.PathValue("profileID"), cloak.Done(fields))
	if err != nil {
		a.profileError(w, err)
		return
	}
	a.logger.InfoContext(r.Context(), "cloak task marked done", "account", session.User.Username, "broker", fields.Broker, "what", fields.What)
	httpjson.Write(w, http.StatusOK, viewCase(v))
}
