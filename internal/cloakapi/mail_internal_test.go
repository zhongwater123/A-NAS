package cloakapi

import (
	"reflect"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/cloak"
)

// The page's view of a mail carries every field of it, the warning that a
// reply may be forged among them.
func TestTheMailViewKeepsEveryField(t *testing.T) {
	m := cloak.Mail{ID: "m1", Kind: cloak.MailReply, Broker: "b", BrokerName: "B", At: time.Unix(1, 0), From: "f", To: "t", Subject: "s",
		Kept: true, Unverified: true}
	v := viewMail(m)
	want := mailView{ID: "m1", Kind: cloak.MailReply, Broker: "b", BrokerName: "B", At: time.Unix(1, 0), From: "f", To: "t", Subject: "s",
		Kept: true, Unverified: true}
	if !reflect.DeepEqual(v, want) {
		t.Fatalf("view = %+v", v)
	}
}
