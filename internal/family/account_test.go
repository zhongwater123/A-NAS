package family

import "testing"

// A deleted account takes with it what only it could see. What it gave the
// family stays, under the name it was written with, and so does everything
// of the others.
func TestRemovingAnAccountKeepsWhatItGaveTheFamily(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	baby := f.family(t)
	record := must(f.store.AddRecord(ctx, mom, baby.ID, RecordInput{Kind: KindJournal, Text: "今天会笑了", OccurredOn: "2026-10-28"}))
	shared := must(f.store.AddTodo(ctx, mom, TodoFields{Title: "交电费", Due: "2026-10-29", OwnerID: mom.AccountID}))
	for _, owner := range []Actor{mom, dad} {
		must(f.store.addTodo(ctx, owner, TodoFields{Title: "复查", Due: "2026-10-29"}, owner.AccountID))
		keys := reminderKeys(must(f.store.TodoReminders(ctx, owner)))
		wantErr(t, f.store.AcknowledgeTodoReminders(ctx, owner, keys), nil)
	}
	must(f.store.SetTodoStatus(ctx, mom, shared.ID, TodoDone))
	must(f.store.Join(ctx, tenant, "舅舅"))
	dads := must(f.store.Todos(ctx, dad))

	// A deletion that was interrupted is repeated.
	for _, gone := range []Actor{mom, tenant, mom} {
		delete(f.accounts, gone.AccountID)
		wantErr(t, f.store.RemoveAccount(ctx, gone.AccountID), nil)
	}
	for _, rows := range []string{"members WHERE account_id", "join_requests WHERE account_id", "hints_seen WHERE account_id",
		"audit_events WHERE actor_user_id", "todos WHERE viewer_id"} {
		if left := f.value("SELECT COUNT(*) FROM "+rows+" IN (?, ?)", mom.AccountID, tenant.AccountID); left != "0" {
			t.Errorf("%s: %s rows left", rows, left)
		}
	}
	if got := must(f.store.Record(ctx, dad, record.ID)); got.AuthorID != mom.AccountID || got.AuthorName != "mom" {
		t.Errorf("the deleted account's record = %+v", got)
	}
	wantEqual(t, "dad's to-dos, the shared one among them", must(f.store.Todos(ctx, dad)), dads)
	if seen := f.value("SELECT COUNT(*) FROM hints_seen"); seen != "2" {
		t.Errorf("dad's acknowledgements = %s, want his 2", seen)
	}
	if members := must(f.store.Overview(ctx, dad)).Members; len(members) != 2 {
		t.Errorf("members = %+v", members)
	}
}
