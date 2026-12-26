import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it } from "vitest";

import { backupHandlers } from "../test/handlers/backup";
import { filesHandlers, ownSpace, sharedSpace } from "../test/handlers/files";
import { server } from "../test/server";
import type { RemovedEntry, Snapshot } from "./api";
import { BackupCenter } from "./BackupCenter";

function shot(spaceId: string): Snapshot {
  return {
    id: spaceId,
    spaceId,
    createdAt: "2026-10-12T03:00:00Z",
    name: "示例快照",
    origin: "scheduled",
    createdBy: "system",
    fileCount: 2,
    sizeBytes: 1024,
  };
}

function item(name: string, lastSeenAt: string, spaceId: string): RemovedEntry {
  return {
    path: name,
    name,
    kind: "directory",
    sizeBytes: 100,
    fileCount: 1,
    snapshotId: spaceId,
    snapshotName: "示例快照",
    origin: "scheduled",
    entryId: name,
    lastSeenAt,
  };
}

it("orders recent missing entries across reads by their exact UTC snapshot time", async () => {
  server.use(
    ...filesHandlers({ spaces: [ownSpace, sharedSpace] }),
    ...backupHandlers({
      snapshots: [shot(ownSpace.id), shot(sharedSpace.id)],
      removed: {
        [ownSpace.id]: [
          item("整秒", "2026-10-12T03:00:00Z", ownSpace.id),
          item("短小数", "2026-10-12T03:00:00.12Z", ownSpace.id),
        ],
        [sharedSpace.id]: [
          item("长小数", "2026-10-12T03:00:00.120000001Z", sharedSpace.id),
          item("下一秒", "2026-10-12T03:00:01Z", sharedSpace.id),
        ],
      },
    }),
  );
  render(<BackupCenter userId="user:owner" isAdmin />);
  const user = userEvent.setup();
  await user.click(
    within(await screen.findByRole("navigation", { name: "备份中心导航" })).getByRole("button", { name: "找回文件" }),
  );
  const list = await screen.findByRole("region", { name: "最近删除或移走" });
  await waitFor(() => expect(within(list).getAllByRole("listitem")).toHaveLength(4));
  expect(
    within(list)
      .getAllByRole("listitem")
      .map((row) => row.querySelector("strong")?.textContent),
  ).toEqual(["下一秒", "长小数", "短小数", "整秒"]);
});
