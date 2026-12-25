package files_test

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/accountid"
	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/files"
)

type searchFixture struct {
	ctx                  context.Context
	service              *files.Service
	accounts             *accounts.Service
	admin, alice, bob    accounts.User
	aliceSpace, bobSpace accounts.Space
	shared               accounts.Space
	volumeRoot           string
}

func newSearchFixture(t *testing.T) *searchFixture {
	t.Helper()
	return newSearchFixtureOn(t, nil)
}

// newSearchFixtureOn serves the files through the file system fileSystem
// makes of the volume's, as production serves them through the File Broker;
// without it, through the volume's.
func newSearchFixtureOn(t *testing.T, fileSystem func(volume files.FileSystem, volumeRoot string) files.FileSystem) *searchFixture {
	t.Helper()
	ctx := context.Background()
	accountStore, err := accounts.OpenSQLite(filepath.Join(t.TempDir(), "accounts.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = accountStore.Close() })
	accountService := accounts.NewService(accountStore, acceptingCredentials{}, accounts.Options{})
	admin, err := accountService.SetupAdministrator(ctx, "owner", "correct horse battery staple")
	if err != nil {
		t.Fatal(err)
	}
	alice, err := accountService.CreateMember(ctx, admin, "alice", "alice password for testing")
	if err != nil {
		t.Fatal(err)
	}
	bob, err := accountService.CreateMember(ctx, admin, "bob", "bob password for testing")
	if err != nil {
		t.Fatal(err)
	}
	aliceSpaces, err := accountService.ListSpaces(ctx, alice)
	if err != nil {
		t.Fatal(err)
	}
	bobSpaces, err := accountService.ListSpaces(ctx, bob)
	if err != nil {
		t.Fatal(err)
	}
	catalog, err := files.OpenSQLite(filepath.Join(t.TempDir(), "files.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = catalog.Close() })
	volumeRoot := filepath.Join(t.TempDir(), "volume")
	options := files.Options{DisableCapacityReserve: true, AllowUnverifiedVolume: true}
	service := files.NewLocalService(catalog, volumeRoot, accountService, options)
	if fileSystem != nil {
		service = files.NewService(catalog, volumeRoot, accountService, fileSystem(files.NewRootFileSystem(volumeRoot, true), volumeRoot), options)
	}
	return &searchFixture{
		ctx: ctx, service: service, accounts: accountService, admin: admin, alice: alice, bob: bob,
		aliceSpace: findPrivateSpace(t, aliceSpaces), bobSpace: findPrivateSpace(t, bobSpaces), shared: findSharedSpace(t, aliceSpaces),
		volumeRoot: volumeRoot,
	}
}

func (f *searchFixture) upload(t *testing.T, actor accounts.User, spaceID, parentID, name string) files.Entry {
	t.Helper()
	entry, err := f.service.Upload(f.ctx, actor, spaceID, parentID, name, strings.NewReader(name))
	if err != nil {
		t.Fatalf("upload %s: %v", name, err)
	}
	return entry
}

func (f *searchFixture) mkdir(t *testing.T, actor accounts.User, spaceID, parentID, name string) files.Entry {
	t.Helper()
	entry, err := f.service.CreateDirectory(f.ctx, actor, spaceID, parentID, name)
	if err != nil {
		t.Fatalf("create %s: %v", name, err)
	}
	return entry
}

func (f *searchFixture) names(t *testing.T, actor accounts.User, query string) []string {
	t.Helper()
	result, err := f.service.SearchNames(f.ctx, actor, query)
	if err != nil {
		t.Fatalf("SearchNames(%q): %v", query, err)
	}
	if result.Indexing {
		t.Errorf("SearchNames(%q) reports names still waiting to be indexed", query)
	}
	names := make([]string, len(result.Items))
	for i, item := range result.Items {
		names[i] = item.Name
	}
	return names
}

func TestFileSearchFindsNamesInTheSpacesAMemberSees(t *testing.T) {
	f := newSearchFixture(t)
	f.upload(t, f.alice, f.aliceSpace.ID, "", "入职体检报告.pdf")
	f.upload(t, f.bob, f.bobSpace.ID, "", "体检单.jpg")
	family := f.mkdir(t, f.admin, f.shared.ID, "", "家庭")
	medical := f.mkdir(t, f.admin, f.shared.ID, family.ID, "医疗")
	f.upload(t, f.admin, f.shared.ID, medical.ID, "2024体检汇总.xlsx")

	if got, want := f.names(t, f.alice, "体检"), []string{"2024体检汇总.xlsx", "入职体检报告.pdf"}; !sameNames(got, want) {
		t.Fatalf("Alice finds %q, want %q: Bob's private space stays out", got, want)
	}
	if got, want := f.names(t, f.bob, "体检"), []string{"2024体检汇总.xlsx", "体检单.jpg"}; !sameNames(got, want) {
		t.Fatalf("Bob finds %q, want %q", got, want)
	}
	if got := f.names(t, f.alice, "体检报告"); !slices.Equal(got, []string{"入职体检报告.pdf"}) {
		t.Fatalf("a longer phrase finds %q", got)
	}
	if got := f.names(t, f.alice, "体"); len(got) != 2 {
		t.Fatalf("one ideograph finds %q, want both visible names", got)
	}
	if got := f.names(t, f.alice, "检报"); !slices.Equal(got, []string{"入职体检报告.pdf"}) {
		t.Fatalf("a pair inside a name finds %q", got)
	}
	if got := f.names(t, f.alice, "体检 2024"); !slices.Equal(got, []string{"2024体检汇总.xlsx"}) {
		t.Fatalf("two words find %q, want the name that holds both", got)
	}

	result, err := f.service.SearchNames(f.ctx, f.alice, "汇总")
	if err != nil || len(result.Items) != 1 {
		t.Fatalf("SearchNames(汇总) = %+v, %v", result, err)
	}
	match := result.Items[0]
	if match.SpaceID != f.shared.ID || match.ParentID != medical.ID || match.Kind != files.EntryKindFile {
		t.Fatalf("match = %+v", match)
	}
	if want := []files.Folder{{ID: family.ID, Name: "家庭"}, {ID: medical.ID, Name: "医疗"}}; !slices.Equal(match.Folders, want) {
		t.Fatalf("folders = %+v, want %+v", match.Folders, want)
	}
	if got := f.names(t, f.alice, "医疗"); !slices.Equal(got, []string{"医疗"}) {
		t.Fatalf("folders are found too: got %q", got)
	}
}

// keptOutOf is the file system as the File Broker gives it to a session
// whose account the permissions of folder keep out: what lies below the
// folder cannot be looked up, as the kernel refuses search permission.
type keptOutOf struct {
	files.FileSystem
	folder, session string
}

func (k keptOutOf) LstatListed(ctx context.Context, root, path string) (files.FileInfo, error) {
	if accountid.SessionToken(ctx) == k.session && strings.HasPrefix(path, k.folder+string(filepath.Separator)) {
		return files.FileInfo{}, &fs.PathError{Op: "lstat", Path: path, Err: fs.ErrPermission}
	}
	return k.FileSystem.LstatListed(ctx, root, path)
}

// TestFileSearchLeavesOutWhatTheMemberCannotReach: the catalog is shared by
// every member, but a folder in the Shared space whose permissions keep Bob
// out keeps its files out of his results, as listing it would; the folder
// itself shows, as it does in the Shared space's listing.
func TestFileSearchLeavesOutWhatTheMemberCannotReach(t *testing.T) {
	f := newSearchFixtureOn(t, func(volume files.FileSystem, volumeRoot string) files.FileSystem {
		return keptOutOf{FileSystem: volume, folder: filepath.Join(volumeRoot, "spaces", "shared", "财务"), session: "bob-session"}
	})
	finance := f.mkdir(t, f.admin, f.shared.ID, "", "财务")
	f.upload(t, f.admin, f.shared.ID, finance.ID, "年度预算.xlsx")
	f.upload(t, f.admin, f.shared.ID, "", "年度预算草稿.xlsx")
	search := func(actor accounts.User, session, query string) []string {
		t.Helper()
		result, err := f.service.SearchNames(accountid.WithSessionToken(f.ctx, session), actor, query)
		if err != nil {
			t.Fatalf("SearchNames(%q): %v", query, err)
		}
		names := make([]string, len(result.Items))
		for i, item := range result.Items {
			names[i] = item.Name
		}
		return names
	}

	if got, want := search(f.alice, "alice-session", "年度预算"), []string{"年度预算.xlsx", "年度预算草稿.xlsx"}; !sameNames(got, want) {
		t.Fatalf("Alice finds %q, want %q", got, want)
	}
	if got, want := search(f.bob, "bob-session", "年度预算"), []string{"年度预算草稿.xlsx"}; !sameNames(got, want) {
		t.Fatalf("Bob finds %q, want %q: the folder he cannot enter hides its files", got, want)
	}
	if got, want := search(f.bob, "bob-session", "财务"), []string{"财务"}; !sameNames(got, want) {
		t.Fatalf("Bob finds %q, want %q", got, want)
	}
}

// TestFileSearchLeavesOutWhatTheMemberCannotList: a folder whose permissions
// let a member through but not list it (only x) keeps the names in it, and in
// the folders below it, out of the results, as browsing there would: opening
// such a name still works for someone who knows it. The permissions are real,
// on the volume the service reads.
func TestFileSearchLeavesOutWhatTheMemberCannotList(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root lists every folder")
	}
	f := newSearchFixtureOn(t, nil)
	box := f.mkdir(t, f.admin, f.shared.ID, "", "投递箱")
	inner := f.mkdir(t, f.admin, f.shared.ID, box.ID, "内层")
	f.upload(t, f.admin, f.shared.ID, box.ID, "预算甲.xlsx")
	f.upload(t, f.admin, f.shared.ID, inner.ID, "预算乙.xlsx")
	f.upload(t, f.admin, f.shared.ID, "", "预算丙.xlsx")
	if got, want := f.names(t, f.alice, "预算"), []string{"预算甲.xlsx", "预算乙.xlsx", "预算丙.xlsx"}; !sameNames(got, want) {
		t.Fatalf("while the folder is listed: found %q, want %q", got, want)
	}

	folder := filepath.Join(f.volumeRoot, "spaces", "shared", "投递箱")
	if err := os.Chmod(folder, 0o111); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(folder, 0o770) })
	if _, err := os.Lstat(filepath.Join(folder, "预算甲.xlsx")); err != nil {
		t.Fatalf("the folder should still let one through: %v", err)
	}
	if got, want := f.names(t, f.alice, "预算"), []string{"预算丙.xlsx"}; !sameNames(got, want) {
		t.Fatalf("in a folder that cannot be listed: found %q, want %q", got, want)
	}
	if got, want := f.names(t, f.alice, "投递箱"), []string{"投递箱"}; !sameNames(got, want) {
		t.Fatalf("the folder itself: found %q, want %q", got, want)
	}
}

func TestFileSearchMatchesWordsByPrefixAndFoldsWidthAndCase(t *testing.T) {
	f := newSearchFixture(t)
	for _, name := range []string{"IMG_20240508_1.jpg", "MVIMG_20240508.jpg", "Report Ｑ3.docx", "notes.txt"} {
		f.upload(t, f.alice, f.aliceSpace.ID, "", name)
	}
	for query, want := range map[string][]string{
		"img":      {"IMG_20240508_1.jpg"},
		"IMG_2024": {"IMG_20240508_1.jpg"},
		"20240508": {"IMG_20240508_1.jpg", "MVIMG_20240508.jpg"},
		"report q": {"Report Ｑ3.docx"},
		"ｒｅｐｏｒｔ":   {"Report Ｑ3.docx"},
		"q3":       {"Report Ｑ3.docx"},
		"_2024":    {"IMG_20240508_1.jpg", "MVIMG_20240508.jpg"},
		".":        {"IMG_20240508_1.jpg", "MVIMG_20240508.jpg", "Report Ｑ3.docx", "notes.txt"},
		"zzz":      {},
	} {
		if got := f.names(t, f.alice, query); !sameNames(got, want) {
			t.Errorf("SearchNames(%q) = %q, want %q", query, got, want)
		}
	}
}

func TestFileSearchRanksExactNamesThenPrefixesThenTheRest(t *testing.T) {
	f := newSearchFixture(t)
	f.upload(t, f.alice, f.aliceSpace.ID, "", "年度报告.docx")
	f.upload(t, f.alice, f.aliceSpace.ID, "", "报告汇总.docx")
	f.upload(t, f.alice, f.aliceSpace.ID, "", "报告.pdf")
	if got, want := f.names(t, f.alice, "报告"), []string{"报告.pdf", "报告汇总.docx", "年度报告.docx"}; !slices.Equal(got, want) {
		t.Fatalf("order = %q, want %q", got, want)
	}
}

func TestFileSearchFollowsRenamesMovesTheRecycleBinAndSamba(t *testing.T) {
	f := newSearchFixture(t)
	entry := f.upload(t, f.alice, f.aliceSpace.ID, "", "草稿.txt")
	if got := f.names(t, f.alice, "草稿"); len(got) != 1 {
		t.Fatalf("found %q before the rename", got)
	}
	renamed, err := f.service.Move(f.ctx, f.alice, entry.ID, f.aliceSpace.ID, "", "定稿.txt")
	if err != nil {
		t.Fatal(err)
	}
	if got := f.names(t, f.alice, "草稿"); len(got) != 0 {
		t.Fatalf("the old name is still found: %q", got)
	}
	if got := f.names(t, f.alice, "定稿"); !slices.Equal(got, []string{"定稿.txt"}) {
		t.Fatalf("the new name finds %q", got)
	}

	moved, err := f.service.Move(f.ctx, f.alice, renamed.ID, f.shared.ID, "", "定稿.txt")
	if err != nil {
		t.Fatal(err)
	}
	result, err := f.service.SearchNames(f.ctx, f.bob, "定稿")
	if err != nil || len(result.Items) != 1 || result.Items[0].SpaceID != f.shared.ID {
		t.Fatalf("after the move to Shared Bob finds %+v, %v", result, err)
	}

	trashed, err := f.service.Delete(f.ctx, f.alice, f.shared.ID, moved.ID)
	if err != nil {
		t.Fatal(err)
	}
	if got := f.names(t, f.alice, "定稿"); len(got) != 0 {
		t.Fatalf("an item in the recycle bin is found: %q", got)
	}
	if _, err := f.service.Restore(f.ctx, f.alice, trashed.ID, "", "", files.ConflictRename); err != nil {
		t.Fatal(err)
	}
	if got := f.names(t, f.alice, "定稿"); len(got) != 1 {
		t.Fatalf("the restored item finds %q", got)
	}

	// A rename over Samba reaches the catalog when the folder is listed.
	root := filepath.Join(f.volumeRoot, "spaces", "private", "alice")
	f.upload(t, f.alice, f.aliceSpace.ID, "", "旧名字.txt")
	if err := os.Rename(filepath.Join(root, "旧名字.txt"), filepath.Join(root, "新名字.txt")); err != nil {
		t.Fatal(err)
	}
	if _, err := f.service.List(f.ctx, f.alice, f.aliceSpace.ID, ""); err != nil {
		t.Fatal(err)
	}
	if got := f.names(t, f.alice, "名字"); !slices.Equal(got, []string{"新名字.txt"}) {
		t.Fatalf("after a Samba rename the search finds %q", got)
	}
}

func TestFileSearchRefusesEmptyAndLongQueries(t *testing.T) {
	f := newSearchFixture(t)
	for _, query := range []string{"", "   ", strings.Repeat("长", 101)} {
		if _, err := f.service.SearchNames(f.ctx, f.alice, query); !errors.Is(err, files.ErrInvalidQuery) {
			t.Errorf("SearchNames(%d characters) error = %v, want ErrInvalidQuery", len([]rune(query)), err)
		}
	}
	if _, err := f.service.SearchNames(f.ctx, f.alice, strings.Repeat("长", 100)); err != nil {
		t.Errorf("100 characters: %v", err)
	}
}

func sameNames(got, want []string) bool {
	got, want = slices.Clone(got), slices.Clone(want)
	slices.Sort(got)
	slices.Sort(want)
	return slices.Equal(got, want)
}
