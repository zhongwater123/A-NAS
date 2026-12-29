package httpapi_test

import (
	"encoding/json"
	"net/http"
	"slices"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/family"
	"github.com/zhongwater123/A-NAS/internal/files"
	"github.com/zhongwater123/A-NAS/internal/httpapi"
)

const todosPath = "/api/v1/todos"

// 家庭待办 is every active account's: nobody here joins the family.
func TestEveryAccountUsesTheTodos(t *testing.T) {
	p := newContentProduct(t, files.Options{}, func(p *contentProduct, to *httpapi.ProductDependencies) {
		to.Family = familyAPI(t, p.dir, p.accounts, nil)
	})
	// Long overdue, so the stage holds even if the test runs across midnight.
	due := time.Now().AddDate(0, 0, -10).Format("2006-01-02")
	add := `{"requestKey":"k1","title":"交电费","category":"bill","due":"` + due + `","amountCents":12345}`
	var todo, repeated family.Todo
	decode(t, p.owner.do(http.MethodPost, todosPath, add, nil, http.StatusCreated).Body, &todo)
	decode(t, p.owner.do(http.MethodPost, todosPath, add, nil, http.StatusCreated).Body, &repeated)
	if repeated.ID != todo.ID || todo.Scope != family.TodoShared || todo.Title != "交电费" || todo.Due != due || todo.AmountCents == nil || *todo.AmountCents != 12345 {
		t.Fatalf("repeated = %+v, first = %+v", repeated, todo)
	}
	p.owner.refused(http.MethodPost, todosPath, `{"title":"换证","ownerId":"nobody"}`, http.StatusUnprocessableEntity, "validation_failed")
	p.owner.refused(http.MethodPost, todosPath, `{"title":"换证","due":"2026-02-30"}`, http.StatusUnprocessableEntity, "validation_failed")
	var list struct {
		Items []family.Todo `json:"items"`
	}
	decode(t, p.alice.do(http.MethodGet, todosPath, "", nil, http.StatusOK).Body, &list)
	if len(list.Items) != 1 || list.Items[0].ID != todo.ID {
		t.Fatalf("alice's to-dos = %+v", list.Items)
	}
	// Any account lists whom a to-do can be given to: the active accounts.
	var owners struct {
		Items []family.TodoOwner `json:"items"`
	}
	decode(t, p.alice.do(http.MethodGet, todosPath+"/owners", "", nil, http.StatusOK).Body, &owners)
	if !slices.Contains(owners.Items, family.TodoOwner{ID: p.aliceUser.ID, Username: "alice"}) {
		t.Fatalf("owners = %+v", owners.Items)
	}
	edit := `{"title":"交电费","category":"bill","due":"` + due + `","ownerId":"` + p.aliceUser.ID + `","amountCents":12345,"version":1}`
	p.alice.do(http.MethodPatch, todosPath+"/"+todo.ID, edit, nil, http.StatusOK)
	p.owner.refused(http.MethodPatch, todosPath+"/"+todo.ID, edit, http.StatusConflict, "changed")

	// Each is reminded and acknowledges for themselves.
	reminders := func(client contentClient) []family.TodoReminder {
		t.Helper()
		var list struct {
			Items []family.TodoReminder `json:"items"`
		}
		decode(t, client.do(http.MethodGet, todosPath+"/reminders", "", nil, http.StatusOK).Body, &list)
		return list.Items
	}
	told := reminders(p.owner)
	if len(told) != 1 || told[0].Stage != family.StageOverdue || told[0].OwnerID != p.aliceUser.ID {
		t.Fatalf("the owner's reminders = %+v", told)
	}
	keys, _ := json.Marshal(map[string][]string{"keys": {told[0].Key}})
	p.owner.do(http.MethodPost, todosPath+"/reminders/seen", string(keys), nil, http.StatusNoContent)
	if again, others := reminders(p.owner), reminders(p.alice); len(again) != 0 || len(others) != 1 {
		t.Fatalf("reminders after the owner saw them = %+v, alice's %+v", again, others)
	}

	p.owner.do(http.MethodPut, todosPath+"/"+todo.ID+"/snooze", `{"days":7}`, nil, http.StatusOK)
	p.alice.do(http.MethodPut, todosPath+"/"+todo.ID+"/status", `{"status":"done"}`, nil, http.StatusOK)
	p.owner.refused(http.MethodPut, todosPath+"/"+todo.ID+"/snooze", `{"days":7}`, http.StatusConflict, "conflict")
	decode(t, p.owner.do(http.MethodPut, todosPath+"/"+todo.ID+"/status", `{"status":"open"}`, nil, http.StatusOK).Body, &todo)
	if todo.Status != family.TodoOpen || todo.RemindRound != 2 || todo.Version != 2 {
		t.Fatalf("opened again = %+v", todo)
	}
	for _, c := range [][3]string{
		{http.MethodPatch, "", edit}, {http.MethodPut, "/snooze", `{"days":7}`}, {http.MethodPut, "/status", `{"status":"done"}`},
	} {
		p.owner.refused(c[0], todosPath+"/todo_missing"+c[1], c[2], http.StatusNotFound, "not_found")
	}
}
