import { screen, waitFor, within } from "@testing-library/react";
import type userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { expect } from "vitest";

import { backupHandlers, schedule } from "./handlers/backup";
import { entry, filesHandlers, folder, sharedSpace } from "./handlers/files";
import { serveDesktop } from "./handlers/shell";
import { apiError, http, server } from "./server";

// A real snapshot restore can hand Files either an ordinary confirmed
// location or an uncertain receipt target. Once it opens Files, count the
// actual directory reads, not the restore dialog's original target lookup.
export function serveFileReceiptNavigation(confirmed = false) {
  const live = folder("原始子目录");
  const snapshot = {
    id: "snapshot:gate",
    spaceId: sharedSpace.id,
    name: "核对快照",
    origin: "manual" as const,
    createdBy: "user:owner",
    createdAt: "2026-10-15T08:00:00Z",
    fileCount: 1,
    sizeBytes: 12,
  };
  const snapFolder = {
    id: "entry:gateFolder",
    snapshotId: snapshot.id,
    name: live.name,
    kind: "directory" as const,
    sizeBytes: 0,
  };
  const snapFile = {
    id: "entry:gateFile",
    snapshotId: snapshot.id,
    parentId: snapFolder.id,
    name: "原始文件.bin",
    kind: "file" as const,
    sizeBytes: 12,
  };
  const sent: unknown[] = [];
  const reads: string[] = [];
  let handoff = false;
  serveDesktop();
  server.use(
    ...backupHandlers({
      snapshots: [snapshot],
      schedules: [schedule(sharedSpace)],
      snapshotEntries: [snapFolder, snapFile],
    }),
    http.post("/api/v1/snapshots/{snapshotId}/entries/{entryId}/restore", async ({ request, response }) => {
      const body = await request.json();
      sent.push(body);
      if (confirmed)
        return response(201).json(entry(body.name, { id: "file:confirmed-restore", parentId: body.parentId }));
      return response.untyped(HttpResponse.error());
    }),
    http.get("/api/v1/spaces/{spaceId}/entries", ({ params, query, response }) => {
      expect(params.spaceId).toBe(sharedSpace.id);
      const parent = query.get("parentId") ?? "";
      if (!handoff) return response(200).json({ items: parent ? [] : [live] });
      reads.push(parent);
      if (!confirmed && parent === live.id) {
        const targetReads = reads.filter((id) => id === live.id).length;
        if (targetReads === 1) return response(404).json(apiError("not_found"));
        if (targetReads === 2) return response.untyped(HttpResponse.json(apiError("unavailable"), { status: 503 }));
      }
      return response(200).json({ items: [parent ? entry("目标核对项.bin", { parentId: parent }) : live] });
    }),
    ...filesHandlers({ spaces: [sharedSpace], entries: [live] }),
  );
  return { live, snapshot, snapFile, reads, sent, beginHandoff: () => (handoff = true) };
}

export async function submitFileRestore(
  user: ReturnType<typeof userEvent.setup>,
  { live, snapshot, snapFile }: ReturnType<typeof serveFileReceiptNavigation>,
) {
  await user.click(await screen.findByRole("button", { name: "打开备份中心" }));
  await user.click(
    within(await screen.findByRole("navigation", { name: "备份中心导航" })).getByRole("button", { name: "快照" }),
  );
  const browser = within(await screen.findByRole("region", { name: "快照 " + snapshot.name }));
  await user.click(await browser.findByRole("button", { name: live.name }));
  await user.click(await browser.findByRole("button", { name: "恢复 " + snapFile.name }));
  const dialog = within(await screen.findByRole("dialog", { name: "恢复文件" }));
  const submit = dialog.getByRole("button", { name: "恢复" });
  await waitFor(() => expect(submit).toBeEnabled());
  await user.click(submit);
}
