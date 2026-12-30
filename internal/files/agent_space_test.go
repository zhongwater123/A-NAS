package files_test

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/files"
)

const agentFolder = "Agent空间"

// makeAgentSpace makes the policy directories of the shared space the way the
// Host Agent does, and returns their entries.
func (f *filesFixture) makeAgentSpace() (agents, member files.Entry) {
	f.t.Helper()
	f.must(os.MkdirAll(filepath.Join(f.volume, "spaces/shared", agentFolder, "alice"), 0o700))
	entries, err := f.service.Tree(f.ctx, f.alice, sharedSpace, "")
	f.must(err)
	for _, entry := range entries {
		switch entry.Path {
		case agentFolder:
			agents = entry.Entry
		case agentFolder + "/alice":
			member = entry.Entry
		}
	}
	return agents, member
}

// The Host Agent makes the agents' folder in the shared space and one in it
// for each member; nothing a member does may take those places.
func TestAgentPolicyNamesCannotBeCreatedThroughFileOperations(t *testing.T) {
	f := newFilesFixture(t)
	ordinary := f.uploadTo(sharedSpace, "", "ordinary.txt", "keep")
	mine := f.upload("", "mine.txt", "keep")
	deleted := f.remove(f.uploadTo(sharedSpace, "", "deleted.txt", "keep").ID)
	begin := func(name string, directories ...string) func() error {
		return func() error {
			return f.tryBegin(files.UploadRequest{
				SpaceID: sharedSpace, Directories: directories, Name: name, Size: 1, Conflict: files.ConflictReplace,
			})
		}
	}
	mkdir := func(parentID, name string) func() error {
		return func() error { return f.tryMkdir(sharedSpace, parentID, name) }
	}
	for what, run := range map[string]func() error{
		"a folder":                      mkdir("", agentFolder),
		"a folder in other letter case": mkdir("", "agent空间"),
		"a resumable upload":            begin(agentFolder),
		"the folder of an upload":       begin("a.txt", agentFolder),
		"an upload":                     func() error { return f.tryUpload(sharedSpace, "", agentFolder, strings.NewReader("impostor")) },
		"a copy":                        func() error { return f.tryCopy(ordinary.ID, "", "", agentFolder) },
		"a move":                        func() error { return f.tryMove(ordinary.ID, "", "", agentFolder) },
		"a move from another space":     func() error { return f.tryMove(mine.ID, sharedSpace, "", agentFolder) },
		"a restored item":               func() error { return f.tryRestore(deleted.ID, "", agentFolder, files.ConflictAsk) },
	} {
		f.refused(what, files.ErrForbidden, run)
	}
	agents, _ := f.makeAgentSpace()
	f.refused("a member's folder", files.ErrForbidden, mkdir(agents.ID, "bob"))
	f.refused("a member's folder for an upload", files.ErrForbidden, begin("a.txt", agentFolder, "bob"))
	// The restriction belongs to the managed location, not the word.
	f.mkdir("", agentFolder)
}

func TestAgentSpacePolicyDirectoriesCannotBeMovedOrDeleted(t *testing.T) {
	f := newFilesFixture(t)
	agents, member := f.makeAgentSpace()
	for _, entry := range []files.Entry{agents, member} {
		f.refused("renaming "+entry.Name, files.ErrForbidden, func() error { return f.tryMove(entry.ID, "", entry.ParentID, "renamed") })
		f.refused("moving away "+entry.Name, files.ErrForbidden, func() error { return f.tryMove(entry.ID, f.space.ID, "", "") })
		f.refused("deleting "+entry.Name, files.ErrForbidden, func() error { return errOf(f.service.Delete(f.ctx, f.alice, sharedSpace, entry.ID)) })
	}
}

// What is in a member's folder is ordinary: a folder upload goes through the
// managed folders, which stay the entries they were.
func TestFolderUploadThroughAgentSpacePreservesDirectoryIDs(t *testing.T) {
	f := newFilesFixture(t)
	agents, member := f.makeAgentSpace()
	upload, err := f.service.BeginUpload(f.ctx, f.alice, files.UploadRequest{
		SpaceID: sharedSpace, Directories: []string{agentFolder, "alice", "资料"}, Name: "empty.txt", Conflict: files.ConflictAsk,
	})
	f.must(err)
	saved := f.commit(upload)
	folders, err := f.service.Folders(f.ctx, f.alice, sharedSpace, saved.Entry.ParentID)
	f.must(err)
	f.equal("the folders of the upload", folders, []files.Folder{
		{ID: agents.ID, Name: agentFolder}, {ID: member.ID, Name: "alice"}, {ID: saved.Entry.ParentID, Name: "资料"},
	})
}
