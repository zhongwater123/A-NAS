import { focusManager } from "@tanstack/react-query";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ComponentProps, createElement } from "react";
import { vi } from "vitest";

import type { FileEntry, Space, Volume } from "../api.generated";
import type { Snapshot, SnapshotEntry } from "../backup/api";
import { BackupCenter } from "../backup/BackupCenter";
import { type BackupOptions, backupHandlers, type Restore, restores, schedule } from "./handlers/backup";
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

// openCenter shows the window to the owner, an administrator unless props say
// otherwise, and goes to the page named. Its frame is hidden while minimized.
export async function openCenter(page?: string, props: Partial<ComponentProps<typeof BackupCenter>> = {}) {
  const user = userEvent.setup();
  const attributes = { hidden: false, "data-window-id": "backup" };
  const center = createElement(BackupCenter, { userId: owner, isAdmin: true, ...props });
  const frame = render(createElement("div", attributes, center)).container.firstElementChild as HTMLElement;
  const nav = within(screen.getByRole("navigation", { name: "备份中心导航" }));
  const go = (name: string) => user.click(nav.getByRole("button", { name }));
  if (page) await go(page);
  return { user, frame, nav, go };
}

// aMinuteLater brings the person back to the window once what it read is due
// to be read again.
export const aMinuteLater = () =>
  act(async () => {
    vi.setSystemTime(Date.now() + 61_000);
    focusManager.setFocused(false);
    focusManager.setFocused(undefined);
  });

// restored is the entry the NAS answers a restore into the personal space with.
export const restored = ({ entryId, body: { parentId, name } }: Restore): FileEntry => ({
  id: "file:restored",
  spaceId: personal.id,
  ...(parentId && { parentId }),
  name,
  kind: entryId === plan.id ? "file" : "directory",
  sizeBytes: plan.sizeBytes,
  modifiedAt: hoursAgo(0),
});

// answerRestores answers each restore as restores does and returns those sent.
export function answerRestores(answer: Parameters<typeof restores>[0]) {
  const { sent, handlers } = restores(answer);
  server.use(...handlers);
  return sent;
}
