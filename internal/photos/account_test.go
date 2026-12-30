package photos_test

import (
	"context"
	"database/sql"
	"errors"
	"maps"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/photos"
)

func TestRemovingAnAccountHandsItsPhotosToTheAdministrator(t *testing.T) {
	service, _, root := newService(t)
	ctx := context.Background()
	alicePrivate, shared := libraries(t, service, alice)
	adminPrivate, _ := libraries(t, service, admin)
	kept := importPhoto(t, service, alice, alicePrivate.ID, "", "kept.png", pngBytes(t, 1))
	trashed := importPhoto(t, service, alice, alicePrivate.ID, "", "trashed.png", pngBytes(t, 2))
	if _, err := service.Trash(ctx, alice, trashed.ID); err != nil {
		t.Fatal(err)
	}
	inShared := importPhoto(t, service, alice, shared.ID, "", "shared.png", pngBytes(t, 3))
	if _, err := service.CreateAlbum(ctx, admin, adminPrivate.ID, "alice 的照片"); err != nil {
		t.Fatal(err)
	}
	before := len(objectFiles(t, root))

	removal := photos.AccountRemoval{UserID: alice.UserID, Transfer: true, AdminID: admin.UserID, AdminUsername: "admin", Album: "alice 的照片"}
	album, err := service.RemoveAccount(ctx, removal)
	if err != nil {
		t.Fatalf("RemoveAccount() error = %v", err)
	}
	// The administrator had an album of that name; the new one gets a number,
	// which the notice names.
	if album != "alice 的照片 (2)" {
		t.Fatalf("RemoveAccount() album = %q, want alice 的照片 (2)", album)
	}
	albums, err := service.Albums(ctx, admin, adminPrivate.ID)
	if err != nil {
		t.Fatal(err)
	}
	var handed photos.Album
	for _, album := range albums {
		if album.Name == "alice 的照片 (2)" {
			handed = album
		}
	}
	if handed.ID == "" || handed.Photos != 1 {
		t.Fatalf("albums = %+v, want alice 的照片 (2) with the one kept photo", albums)
	}
	page, err := service.AlbumPhotos(ctx, admin, handed.ID, "", 10)
	if err != nil || len(page.Assets) != 1 || page.Assets[0].Name != kept.Name || page.Assets[0].LibraryID != adminPrivate.ID {
		t.Fatalf("handed-over photos = %+v, %v", page.Assets, err)
	}
	if _, err := service.Get(ctx, alice, kept.ID); !errors.Is(err, photos.ErrNotFound) {
		t.Fatalf("alice's photo is still there: %v", err)
	}
	if _, err := service.Get(ctx, admin, inShared.ID); err != nil {
		t.Fatalf("the shared photo alice uploaded is gone: %v", err)
	}
	// The trashed photo's original went; the kept one's is shared with the copy.
	if after := len(objectFiles(t, root)); after != before-1 {
		t.Fatalf("object files %d → %d, want one fewer", before, after)
	}
	// Sent again, it finds nothing left to do.
	if album, err := service.RemoveAccount(ctx, removal); err != nil || album != "" {
		t.Fatalf("RemoveAccount() again = %q, %v; want no album", album, err)
	}
	if albums, _ := service.Albums(ctx, admin, adminPrivate.ID); len(albums) != 2 {
		t.Fatalf("a second removal made another album: %+v", albums)
	}
}

func TestRemovingAnAccountWithoutTransferDeletesItsLibrary(t *testing.T) {
	service, _, root := newService(t)
	ctx := context.Background()
	alicePrivate, _ := libraries(t, service, alice)
	bobPrivate, _ := libraries(t, service, bob)
	only := importPhoto(t, service, alice, alicePrivate.ID, "", "only.png", pngBytes(t, 4))
	both := pngBytes(t, 5)
	importPhoto(t, service, alice, alicePrivate.ID, "", "both.png", both)
	bobs := importPhoto(t, service, bob, bobPrivate.ID, "", "both.png", both)
	before := len(objectFiles(t, root))

	if _, err := service.RemoveAccount(ctx, photos.AccountRemoval{UserID: alice.UserID}); err != nil {
		t.Fatalf("RemoveAccount() error = %v", err)
	}
	if _, err := service.Get(ctx, admin, only.ID); !errors.Is(err, photos.ErrNotFound) {
		t.Fatalf("alice's photo is still there: %v", err)
	}
	if _, err := service.Get(ctx, bob, bobs.ID); err != nil {
		t.Fatalf("bob's copy of the same original is gone: %v", err)
	}
	if after := len(objectFiles(t, root)); after != before-1 {
		t.Fatalf("object files %d → %d, want only alice's own original gone", before, after)
	}
	// A new account of that name starts with an empty library.
	again := photos.Principal{UserID: "user:alice-2"}
	fresh, _ := libraries(t, service, again)
	if page, err := service.Timeline(ctx, again, fresh.ID, "", 10); err != nil || len(page.Assets) != 0 {
		t.Fatalf("the new account's library = %+v, %v", page.Assets, err)
	}
}

func TestRemovingAnAccountRefusesToHandItsPhotosToItself(t *testing.T) {
	service, _, _ := newService(t)
	_, err := service.RemoveAccount(context.Background(), photos.AccountRemoval{UserID: alice.UserID, Transfer: true, AdminID: alice.UserID})
	if err == nil {
		t.Fatal("an account's photos were handed to itself")
	}
}

// With every photo in the trash there is nothing to hand over: no album is
// made, so the notice names none.
func TestRemovingAnAccountWithOnlyTrashedPhotosMakesNoAlbum(t *testing.T) {
	service, _, _ := newService(t)
	ctx := context.Background()
	alicePrivate, _ := libraries(t, service, alice)
	adminPrivate, _ := libraries(t, service, admin)
	trashed := importPhoto(t, service, alice, alicePrivate.ID, "", "trashed.png", pngBytes(t, 6))
	if _, err := service.Trash(ctx, alice, trashed.ID); err != nil {
		t.Fatal(err)
	}
	removal := photos.AccountRemoval{UserID: alice.UserID, Transfer: true, AdminID: admin.UserID, AdminUsername: "admin", Album: "alice 的照片"}
	album, err := service.RemoveAccount(ctx, removal)
	if err != nil || album != "" {
		t.Fatalf("RemoveAccount() = %q, %v; want no album", album, err)
	}
	if albums, err := service.Albums(ctx, admin, adminPrivate.ID); err != nil || len(albums) != 0 {
		t.Fatalf("the administrator's albums = %+v, %v", albums, err)
	}
}

// rowsNaming counts, table by table, the catalog's rows that hold one of the
// values in any column. It reads the tables from the catalog, so a table
// added later is looked at too.
func rowsNaming(t *testing.T, root string, values ...string) map[string]int {
	t.Helper()
	ctx := context.Background()
	db, err := sql.Open("sqlite3", filepath.Join(root, "catalog.db")+"?_busy_timeout=5000")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	rows, err := db.QueryContext(ctx, `SELECT m.name, c.name FROM sqlite_schema m, pragma_table_info(m.name) c
WHERE m.type = 'table' AND m.name NOT LIKE 'sqlite_%'`)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rows.Close() }()
	columns := map[string][]string{}
	for rows.Next() {
		var table, column string
		if err := rows.Scan(&table, &column); err != nil {
			t.Fatal(err)
		}
		columns[table] = append(columns[table], `"`+column+`"`)
	}
	if err := errors.Join(rows.Err(), rows.Close()); err != nil {
		t.Fatal(err)
	}
	found := map[string]int{}
	for table, names := range columns {
		conditions := make([]string, len(values))
		args := make([]any, len(values))
		for i, value := range values {
			conditions[i], args[i] = "? IN ("+strings.Join(names, ", ")+")", value
		}
		var count int
		query := `SELECT COUNT(*) FROM "` + table + `" WHERE ` + strings.Join(conditions, " OR ")
		if err := db.QueryRowContext(ctx, query, args...).Scan(&count); err != nil {
			t.Fatalf("%s: %v", query, err)
		}
		if count > 0 {
			found[table] = count
		}
	}
	return found
}

// needRows fails unless the catalog held something in each of the tables: a
// removal that finds them empty shows nothing.
func needRows(t *testing.T, found map[string]int, tables ...string) {
	t.Helper()
	for _, table := range tables {
		if found[table] == 0 {
			t.Fatalf("no row of the account in %s before it is removed; rows = %v", table, found)
		}
	}
}

// Everything a member makes in their library goes with the account: folders,
// albums, the people found and named, and the audit. Another member with the
// same things keeps all of theirs.
func TestRemovingAnAccountRemovesItsFoldersAlbumsAndPeople(t *testing.T) {
	ctx := context.Background()
	service, root := newPeopleService(t)
	private := map[string]string{}
	for i, member := range []photos.Principal{alice, bob} {
		library, _ := libraries(t, service, member)
		private[member.UserID] = library.ID
		folder, err := service.CreateDirectory(ctx, member, library.ID, "", "旅行")
		if err != nil {
			t.Fatal(err)
		}
		for n := range 4 {
			importPhoto(t, service, member, library.ID, folder.ID, string(rune('a'+n))+".png", peoplePhoto(t, uint8(10*i+n), 0))
		}
	}
	organise(t, service, newFacingEmbedder())
	for _, member := range []photos.Principal{alice, bob} {
		found := people(t, service, member, false)
		if len(found) != 1 {
			t.Fatalf("People(%s) = %+v, want one", member.UserID, found)
		}
		name := "小明"
		if _, err := service.UpdatePerson(ctx, member, found[0].ID, photos.PersonChange{Name: &name}); err != nil {
			t.Fatal(err)
		}
		page, err := service.PersonPhotos(ctx, member, found[0].ID, "", 10)
		if err != nil || len(page.Assets) == 0 {
			t.Fatalf("PersonPhotos(%s) = %+v, %v", member.UserID, page.Assets, err)
		}
		if err := service.RemoveFromPerson(ctx, member, found[0].ID, page.Assets[0].ID); err != nil {
			t.Fatal(err)
		}
		album, err := service.CreateAlbum(ctx, member, private[member.UserID], "全家福")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := service.AddToAlbum(ctx, member, album.ID, page.Assets[0].ID); err != nil {
			t.Fatal(err)
		}
	}
	needRows(t, rowsNaming(t, root, alice.UserID, private[alice.UserID]), "libraries", "directories", "assets", "albums", "album_assets",
		"people", "person_occurrences", "occurrence_rejections", "audit_events")
	bobs := rowsNaming(t, root, bob.UserID, private[bob.UserID])

	if _, err := service.RemoveAccount(ctx, photos.AccountRemoval{UserID: alice.UserID}); err != nil {
		t.Fatalf("RemoveAccount() error = %v", err)
	}
	if left := rowsNaming(t, root, alice.UserID, private[alice.UserID]); len(left) != 0 {
		t.Errorf("rows of the removed account = %v, want none", left)
	}
	if after := rowsNaming(t, root, bob.UserID, private[bob.UserID]); !maps.Equal(after, bobs) {
		t.Errorf("bob's rows %v → %v, want them unchanged", bobs, after)
	}
}

// A correction belongs to the original and stands while another library holds
// it (ADR 0033). What was changed from the removed library, and what the
// account's assistant was given for photos of others, goes.
func TestRemovingAnAccountForgetsItsTextChangesAndHandles(t *testing.T) {
	ctx := context.Background()
	root := filepath.Join(t.TempDir(), "photos")
	embedder := newReadingEmbedder()
	embedder.text, embedder.answer = idCardText, idCardAnswer
	service := routeService(t, root, embedder, redRoute(t, "colour-1"))
	private, shared := libraries(t, service, namedAlice)
	libraries(t, service, namedBob)
	card := importPhoto(t, service, namedBob, shared.ID, "", "card.png", red)
	copied, err := service.Copy(ctx, namedAlice, card.ID, private.ID, "")
	if err != nil {
		t.Fatal(err)
	}
	index(t, service, embedder)
	if _, err := service.CorrectText(ctx, namedAlice, copied.ID, "住址", "某市某路2号"); err != nil {
		t.Fatal(err)
	}
	assistant := photos.Principal{UserID: namedAlice.UserID, Username: "alice", Assistant: true}
	if _, err := service.Text(ctx, assistant, card.ID); err != nil {
		t.Fatal(err)
	}
	needRows(t, rowsNaming(t, root, namedAlice.UserID, private.ID), "text_changes", "text_handles", "audit_events")

	if _, err := service.RemoveAccount(ctx, photos.AccountRemoval{UserID: namedAlice.UserID}); err != nil {
		t.Fatalf("RemoveAccount() error = %v", err)
	}
	left := rowsNaming(t, root, namedAlice.UserID, private.ID)
	if tables := slices.Sorted(maps.Keys(left)); !slices.Equal(tables, []string{"text_corrections"}) {
		t.Errorf("rows of the removed account = %v, want only the correction of the original bob still has", left)
	}
	text, err := service.Text(ctx, namedBob, card.ID)
	if err != nil {
		t.Fatal(err)
	}
	if address := fieldNamed(t, text, "住址"); address.Value != "某市某路2号" {
		t.Errorf("住址 for bob = %+v, want the correction", address)
	}
}
