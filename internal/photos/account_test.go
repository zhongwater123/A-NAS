package photos_test

import (
	"context"
	"errors"
	"maps"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/photos"
)

func TestRemovingAnAccountHandsItsPhotosToTheAdministrator(t *testing.T) {
	service, c, root := newService(t)
	ctx := context.Background()
	alicePrivate, shared := libraries(t, service, alice)
	bobPrivate, _ := libraries(t, service, bob)
	adminPrivate, _ := libraries(t, service, admin)
	kept := importPhoto(t, service, alice, alicePrivate.ID, "", "kept.png", pngBytes(t, 1))
	inShared := importPhoto(t, service, alice, shared.ID, "", "shared.png", pngBytes(t, 3))
	for _, trashed := range []photos.Asset{
		importPhoto(t, service, alice, alicePrivate.ID, "", "trashed.png", pngBytes(t, 2)),
		importPhoto(t, service, bob, bobPrivate.ID, "", "trashed.png", pngBytes(t, 4)),
	} {
		if _, err := service.Trash(ctx, photos.Principal{UserID: trashed.UploadedBy}, trashed.ID); err != nil {
			t.Fatal(err)
		}
	}
	const name = "alice 的照片"
	_, tagErr := service.AddTag(ctx, alice, kept.ID, "海边")
	_, albumErr := service.CreateAlbum(ctx, admin, adminPrivate.ID, name)
	if err := errors.Join(tagErr, albumErr); err != nil {
		t.Fatal(err)
	}
	removal := func(userID, adminID string) photos.AccountRemoval {
		return photos.AccountRemoval{UserID: userID, Transfer: true, AdminID: adminID, AdminUsername: "admin", Album: name}
	}

	// Photos cannot go to nobody or to the account itself.
	for _, invalid := range []photos.AccountRemoval{removal("", admin.UserID), removal(alice.UserID, ""), removal(alice.UserID, alice.UserID)} {
		if _, err := service.RemoveAccount(ctx, invalid); err == nil {
			t.Fatalf("RemoveAccount(%+v) succeeded", invalid)
		}
	}
	details(t, service, alice, kept.ID)

	// The administrator had an album of that name; the new one gets a number,
	// which the notice names.
	c.Advance(time.Hour)
	album, err := service.RemoveAccount(ctx, removal(alice.UserID, admin.UserID))
	if err != nil || album != name+" (2)" {
		t.Fatalf("RemoveAccount() = %q, %v; want the album %s (2)", album, err, name)
	}
	albums, err := service.Albums(ctx, admin, adminPrivate.ID)
	if err != nil || len(albums) != 2 || albums[0].Name != album {
		t.Fatalf("albums = %+v, %v; want %s first of two", albums, err, album)
	}
	if got := albumPhotos(t, service, admin, albums[0].ID); len(got) != 1 {
		t.Fatalf("handed-over photos = %v, want the kept one alone", got)
	}
	want := kept
	want.ID, want.LibraryID, want.UploadedBy, want.ImportedAt = albums[0].CoverID, adminPrivate.ID, admin.UserID, c.Now()
	want.Tags, want.Albums = []string{"海边"}, []photos.AlbumRef{{ID: albums[0].ID, Name: album}}
	if got := details(t, service, admin, albums[0].CoverID); !reflect.DeepEqual(got, want) {
		t.Fatalf("the photo handed over = %+v, want %+v", got, want)
	}
	if _, err := service.Get(ctx, alice, kept.ID); !errors.Is(err, photos.ErrNotFound) {
		t.Fatalf("alice's photo is still there: %v", err)
	}
	details(t, service, admin, inShared.ID)

	// Sent again it finds nothing left to do, and an account with its photos
	// in the trash has nothing to hand over: neither makes an album.
	for _, userID := range []string{alice.UserID, bob.UserID} {
		if album, err := service.RemoveAccount(ctx, removal(userID, admin.UserID)); err != nil || album != "" {
			t.Fatalf("RemoveAccount(%s) = %q, %v; want no album", userID, album, err)
		}
	}
	if albums, err := service.Albums(ctx, admin, adminPrivate.ID); err != nil || len(albums) != 2 {
		t.Fatalf("the administrator's albums = %+v, %v; want the two", albums, err)
	}
	// The originals of the trashed photos went; the kept one's is shared.
	if files := objectFiles(t, root); len(files) != 2 {
		t.Fatalf("originals left = %v, want the kept photo's and the shared one's", files)
	}
}

// rowsNaming counts, table by table, the catalog's rows that hold one of the
// values in any column. It reads the tables from the catalog, so a table
// added later is looked at too.
func rowsNaming(t *testing.T, root string, values ...string) map[string]int {
	t.Helper()
	ctx := context.Background()
	db := catalogDB(t, root)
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
// albums, the people found and named, the audit and the originals. Another
// member with the same things, one original among them, keeps all of theirs.
func TestRemovingAnAccountDeletesItsLibrary(t *testing.T) {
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
		importPhoto(t, service, member, library.ID, "", "both.png", pngBytes(t, 5))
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
	files := len(objectFiles(t, root))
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
	if after := len(objectFiles(t, root)); after != files-4 {
		t.Errorf("originals %d → %d, want alice's own four gone", files, after)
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
