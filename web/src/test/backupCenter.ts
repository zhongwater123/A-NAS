import type { FileEntry, Space, Volume } from "../api.generated";
import type { Snapshot, SnapshotEntry } from "../backup/api";
import { type BackupOptions, backupHandlers, schedule } from "./handlers/backup";
import { filesHandlers } from "./handlers/files";
import { server } from "./server";
import { fixToday } from "./today";

// The spaces and snapshots of the backup center's tests. Their times count
// from the fixed day, so this file fixes it before reading the clock.
fixToday();

export const owner = "user:owner";
export const personal: Space = {
  id: "space:personal",
  kind: "private",
  name: "owner",
  ownerUserId: owner,
  createdAt: "2026-10-01T00:00:00Z",
};
export const shared: Space = { id: "space:shared", kind: "shared", name: "Shared", createdAt: "2026-10-01T00:00:00Z" };
export const viewed: Space = {
  id: "space:alice",
  kind: "private",
  name: "alice",
  ownerUserId: "user:alice",
  createdAt: "2026-10-01T00:00:00Z",
  viewing: { grantId: "grant:1", expiresAt: "2026-10-12T12:00:00Z" },
};

export const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
export const nightly: Snapshot = {
  id: "snapshot:nightly",
  spaceId: personal.id,
  name: "定时快照 2026-10-12 03:00",
  origin: "scheduled",
  createdBy: "system",
  createdAt: hoursAgo(3),
  fileCount: 3,
  sizeBytes: 3_145_728,
};
export const manual: Snapshot = {
  id: "snapshot:manual",
  spaceId: personal.id,
  name: "交付前",
  origin: "manual",
  createdBy: owner,
  createdAt: hoursAgo(30),
  fileCount: 2,
  sizeBytes: 2048,
};
export const familyShot: Snapshot = {
  id: "snapshot:family",
  spaceId: shared.id,
  name: "整理家庭文件",
  origin: "manual",
  createdBy: owner,
  createdAt: hoursAgo(50),
  fileCount: 1,
  sizeBytes: 100,
};

export const folder: SnapshotEntry = {
  id: "entry:docs",
  snapshotId: nightly.id,
  name: "文档",
  kind: "directory",
  sizeBytes: 0,
  modifiedAt: hoursAgo(40),
};
export const plan: SnapshotEntry = {
  id: "entry:plan",
  snapshotId: nightly.id,
  parentId: folder.id,
  name: "计划.docx",
  kind: "file",
  sizeBytes: 2048,
  modifiedAt: hoursAgo(40),
};
export const liveDocs: FileEntry = {
  id: "file:docs",
  spaceId: personal.id,
  name: "文档",
  kind: "directory",
  sizeBytes: 0,
  modifiedAt: hoursAgo(1),
};

// serve answers the backup center for the owner: the personal space with two
// snapshots and a daily schedule, the shared one with one snapshot and none,
// and alice's space, viewed through Administrative Viewing Mode. options
// replace any of that; entries are what the spaces hold now.
export function serve({
  entries = [liveDocs],
  volumes = [],
  ...options
}: BackupOptions & { entries?: FileEntry[]; volumes?: Volume[] } = {}) {
  server.use(
    ...filesHandlers({ spaces: [personal, shared, viewed], entries, volumes }),
    ...backupHandlers({
      snapshots: [nightly, manual, familyShot],
      schedules: [
        schedule(personal, { enabled: true, nextRunAt: new Date(Date.now() + 3_600_000).toISOString() }),
        schedule(shared),
      ],
      snapshotEntries: [folder, plan],
      ...options,
    }),
  );
}
