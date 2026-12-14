package files

import (
	"path/filepath"
	"testing"
)

const collisionSpace = "space:probe"

func newCaseTwinCatalog(tb testing.TB) *Store {
	tb.Helper()
	store, err := OpenSQLite(filepath.Join(tb.TempDir(), "files.db"))
	if err != nil {
		tb.Fatal(err)
	}
	tb.Cleanup(func() { _ = store.Close() })
	return store
}

func TestCaseTwinPreservesSelectedRowsAndExclusions(t *testing.T) {
	ctx := t.Context()
	store := newCaseTwinCatalog(t)
	service := &Service{store: store}
	type catalogRow struct {
		id, space, parent string
		name              any
		relative, kind    string
		trashed           bool
	}
	rows := []catalogRow{
		{"other-space", "space:other", "folder:example", "IMG_00001.JPG", "IMG_00001.JPG", KindFile, false},
		{"other-parent", collisionSpace, "folder:other", "IMG_00001.JPG", "other/IMG_00001.JPG", KindFile, false},
		{"already-trashed", collisionSpace, "folder:example", "IMG_00001.JPG", ".a-nas-trash/owner/old", KindFile, true},
		{"unplaced", collisionSpace, "folder:example", "IMG_00001.JPG", unplacedPath("unplaced"), KindFile, false},
		{"exact", collisionSpace, "folder:example", "img_00001.jpg", "folder/img_00001.jpg", KindFile, false},
		{"z-first", collisionSpace, "folder:example", "IMG_00001.JPG", "folder/IMG_00001.JPG", KindDirectory, false},
		{"a-second", collisionSpace, "folder:example", "Img_00001.JPG", "folder/Img_00001.JPG", KindFile, false},
		{"length-neighbor", collisionSpace, "folder:example", "IMG_000001.JPG", "folder/IMG_000001.JPG", KindFile, false},
		{"kelvin", collisionSpace, "folder:example", "Keep.JPG", "folder/Keep.JPG", KindDirectory, false},
		{"ascii-k", collisionSpace, "folder:example", "KITE.JPG", "folder/KITE.JPG", KindFile, false},
		{"long-s", collisionSpace, "folder:example", "ſand.JPG", "folder/ſand.JPG", KindFile, false},
		{"ascii-s", collisionSpace, "folder:example", "SUN.JPG", "folder/SUN.JPG", KindFile, false},
		{"non-ascii", collisionSpace, "folder:example", "Étagère.JPG", "folder/Étagère.JPG", KindDirectory, false},
		{"legacy", collisionSpace, "folder:example", "OLD:NOTE.JPG", "folder/OLD:NOTE.JPG", KindFile, false},
		{"legacy-blob", collisionSpace, "folder:example", []byte("IMG_00011.JPG"), "folder/IMG_00011.JPG", KindFile, false},
		{"blob-text-alias", collisionSpace, "folder:example", "Img_00011.JPG", "folder/Img_00011.JPG", KindDirectory, false},
		{"legacy-nul-suffix", collisionSpace, "folder:example", "IMG_00022.JPG\x00kept", "folder/legacy-nul-suffix", KindFile, false},
		{"legacy-nul", collisionSpace, "folder:example", "NULBYTE\x00.JPG", "folder/legacy-nul", KindFile, false},
		{"legacy-invalid", collisionSpace, "folder:example", "RAW\xff.JPG", "folder/legacy-invalid", KindFile, false},
	}
	for i, row := range rows {
		_, err := store.db.ExecContext(ctx,
			"INSERT INTO entries(id,space_id,parent_id,name,kind,relative_path,inode,size_bytes,modified_at,trashed) VALUES(?,?,?,?,?,?,?,0,'',?)",
			row.id, row.space, row.parent, row.name, row.kind, row.relative, i+1, row.trashed)
		if err != nil {
			t.Fatal(err)
		}
	}
	// The selected entry determines whether a replacement is a file or
	// directory. A different scan order must not change it.
	if _, err := store.db.ExecContext(ctx, "PRAGMA reverse_unordered_selects = ON"); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ title, name, except, id, kind string }{
		{"first-reported-in-existing-order", "img_00001.jpg", "", "z-first", KindDirectory},
		{"excluded-id-falls-through", "img_00001.jpg", "z-first", "a-second", KindFile},
		{"stem-length-not-a-match", "img_0001.jpg", "", "", ""},
		{"ascii-no-match", "img_99999.jpg", "", "", ""},
		{"kelvin-with-ascii-query", "keep.jpg", "", "kelvin", KindDirectory},
		{"kelvin-with-nonascii-query", "Kite.jpg", "", "ascii-k", KindFile},
		{"long-s-with-ascii-query", "sand.jpg", "", "long-s", KindFile},
		{"long-s-with-nonascii-query", "ſun.jpg", "", "ascii-s", KindFile},
		{"unicode-same-rune-count", "étagère.jpg", "", "non-ascii", KindDirectory},
		{"legacy-nonportable", "old:note.jpg", "", "legacy", KindFile},
		{"legacy-byte-name-before-text-alias", "img_00011.jpg", "", "legacy-blob", KindFile},
		{"excluded-legacy-byte-name-finds-text-alias", "img_00011.jpg", "legacy-blob", "blob-text-alias", KindDirectory},
		{"ascii-prefix-is-not-legacy-nul-twin", "img_00022.jpg", "", "", ""},
		{"legacy-nul", "nulbyte\x00.jpg", "", "legacy-nul", KindFile},
		{"legacy-invalid-utf8", "raw\xff.jpg", "", "legacy-invalid", KindFile},
		{"nul-is-not-ascii-twin", "nulbyte.jpg", "", "", ""},
		{"empty", "", "", "", ""},
	} {
		t.Run(tc.title, func(t *testing.T) {
			got, found, err := service.caseTwin(ctx, collisionSpace, "folder:example", tc.name, tc.except)
			if err != nil || found != (tc.id != "") || got.ID != tc.id || string(got.Kind) != tc.kind {
				t.Fatalf("%q except %q: got %+v, %v, %v; want ID=%q kind=%q",
					tc.name, tc.except, got, found, err, tc.id, tc.kind)
			}
			if found && (got.SpaceID != collisionSpace || got.ParentID != "folder:example") {
				t.Fatalf("unexpected location: %+v", got)
			}
		})
	}

}

func TestSQLiteCaseFoldPrefilterOnlyAcceptsPortableASCIIWithoutUnicodeTwins(t *testing.T) {
	for _, tc := range []struct {
		name string
		want bool
	}{
		{"IMG_01234.JPG", true},
		{"album.txt", true},
		{"a-0_.x", true},
		{"keep.jpg", false},
		{"SAND.jpg", false},
		{"Keep.jpg", false},
		{"ſand.jpg", false},
		{"é.jpg", false},
		{"", false},
		{".", false},
		{"old:note.jpg", false},
		{"CON.jpg", false},
		{"hidden.", false},
		{"nulbyte\x00.jpg", false},
		{"raw\xff.jpg", false},
	} {
		if got := sqliteCaseFoldSafe(tc.name); got != tc.want {
			t.Errorf("sqliteCaseFoldSafe(%q) = %v, want %v", tc.name, got, tc.want)
		}
	}
}
