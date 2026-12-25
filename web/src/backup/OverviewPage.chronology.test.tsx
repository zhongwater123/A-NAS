import { render, screen, within } from "@testing-library/react";
import { expect, it } from "vitest";

import { backupHandlers, schedule } from "../test/handlers/backup";
import { filesHandlers, ownSpace, sharedSpace } from "../test/handlers/files";
import { server } from "../test/server";
import type { Snapshot } from "./api";
import { BackupCenter } from "./BackupCenter";

function shot(spaceId: string, createdAt: string): Snapshot {
  return {
    id: spaceId,
    spaceId,
    createdAt,
    name: "测试快照",
    origin: "scheduled",
    createdBy: "system",
    fileCount: 2,
    sizeBytes: 1024,
  };
}

it("reports the actual latest and next snapshot spaces for exact and fractional UTC timestamps", async () => {
  server.use(
    ...filesHandlers({ spaces: [ownSpace, sharedSpace] }),
    ...backupHandlers({
      snapshots: [shot(ownSpace.id, "2026-10-12T03:00:00Z"), shot(sharedSpace.id, "2026-10-12T03:00:00.5Z")],
      schedules: [
        schedule(ownSpace, { enabled: true, nextRunAt: "2027-01-12T03:00:00Z" }),
        schedule(sharedSpace, { enabled: true, nextRunAt: "2027-01-12T03:00:00.5Z" }),
      ],
    }),
  );
  render(<BackupCenter userId="user:owner" isAdmin />);
  const region = await screen.findByRole("region", { name: "保护状态" });
  await within(region).findByText("防误删已开启");
  expect.soft(within(region).getByText("最近一次快照").nextElementSibling).toHaveTextContent("共享空间");
  expect.soft(within(region).getByText("下次定时快照").nextElementSibling).toHaveTextContent("个人空间");
});
