import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { describe, expect, it } from "vitest";

import type { FileEntry, Space } from "../api.generated";
import { type BackupOptions, backupHandlers, schedule } from "../test/handlers/backup";
import { filesHandlers } from "../test/handlers/files";
import { apiError, http, server } from "../test/server";
import { fixToday } from "../test/today";
import type { Snapshot, SnapshotEntry } from "./api";
import { BackupCenter } from "./BackupCenter";

fixToday();

const owner = "user:owner";
const personal: Space = {
  id: "space:personal",
  kind: "private",
  name: "owner",
  ownerUserId: owner,
  createdAt: "2026-10-01T00:00:00Z",
};
const shared: Space = { id: "space:shared", kind: "shared", name: "Shared", createdAt: "2026-10-01T00:00:00Z" };
const viewed: Space = {
  id: "space:alice",
  kind: "private",
  name: "alice",
  ownerUserId: "user:alice",
  createdAt: "2026-10-01T00:00:00Z",
  viewing: { grantId: "grant:1", expiresAt: "2026-10-12T12:00:00Z" },
};

const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
const nightly: Snapshot = {
  id: "snapshot:nightly",
  spaceId: personal.id,
  name: "定时快照 2026-10-12 03:00",
  origin: "scheduled",
  createdBy: "system",
  createdAt: hoursAgo(3),
  fileCount: 3,
  sizeBytes: 3_145_728,
};
const manual: Snapshot = {
  id: "snapshot:manual",
  spaceId: personal.id,
  name: "交付前",
  origin: "manual",
  createdBy: owner,
  createdAt: hoursAgo(30),
  fileCount: 2,
  sizeBytes: 2048,
};
const familyShot: Snapshot = {
  id: "snapshot:family",
  spaceId: shared.id,
  name: "整理家庭文件",
  origin: "manual",
  createdBy: owner,
  createdAt: hoursAgo(50),
  fileCount: 1,
  sizeBytes: 100,
};

const folder: SnapshotEntry = {
  id: "entry:docs",
  snapshotId: nightly.id,
  name: "文档",
  kind: "directory",
  sizeBytes: 0,
  modifiedAt: hoursAgo(40),
};
const plan: SnapshotEntry = {
  id: "entry:plan",
  snapshotId: nightly.id,
  parentId: folder.id,
  name: "计划.docx",
  kind: "file",
  sizeBytes: 2048,
  modifiedAt: hoursAgo(40),
};
const liveDocs: FileEntry = {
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
function serve({ entries = [liveDocs], ...options }: BackupOptions & { entries?: FileEntry[] } = {}) {
  server.use(
    ...filesHandlers({ spaces: [personal, shared, viewed], entries }),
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

describe("snapshot management receipts", () => {
  const open = async () => {
    const user = userEvent.setup();
    render(<BackupCenter userId={owner} isAdmin />);
    await user.click(
      within(await screen.findByRole("navigation", { name: "备份中心导航" })).getByRole("button", { name: "快照" }),
    );
    const browser = within(await screen.findByRole("region", { name: "快照 " + nightly.name }));
    return { user, browser };
  };
  const refreshed = (getWrites: () => number, tally: () => number) =>
    http.get("/api/v1/spaces/{spaceId}/snapshots", ({ params, response }) => {
      if (params.spaceId === personal.id && getWrites()) {
        if (tally() === 1) return HttpResponse.json(apiError("unavailable", "read unavailable"), { status: 503 });
        return response(200).json({ items: [nightly, manual] });
      }
    });
  it("blocks an old keep action after a confirmed keep, failed GET, and stale list", async () => {
    serve();
    let writes = 0,
      reads = 0;
    server.use(
      http.post("/api/v1/snapshots/{snapshotId}/keep", ({ params, response }) => {
        expect(params.snapshotId).toBe(nightly.id);
        writes++;
        return response(200).json({ ...nightly, origin: "manual" });
      }),
      refreshed(
        () => writes,
        () => ++reads,
      ),
    );
    const { user, browser } = await open();
    const button = browser.getByRole("button", { name: "长期保留" });
    await user.click(button);
    expect(await screen.findByText(/已保留这份快照/)).toBeVisible();
    expect(reads).toBe(1);
    if (button.isConnected) expect(button).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "刷新快照" }));
    await waitFor(() => expect(reads).toBe(2));
    const current = () =>
      within(screen.getByRole("region", { name: "快照 " + nightly.name })).getByRole("button", { name: "长期保留" });
    await waitFor(() => expect(current()).toBeDisabled());
    await user.click(current());
    expect(writes).toBe(1);
  });
  it("separates confirmed deletion from a failed list refresh", async () => {
    serve();
    let writes = 0,
      reads = 0;
    server.use(
      http.delete("/api/v1/snapshots/{snapshotId}", ({ params, response }) => {
        expect(params.snapshotId).toBe(nightly.id);
        writes++;
        return response(204).empty();
      }),
      refreshed(
        () => writes,
        () => ++reads,
      ),
    );
    const { user, browser } = await open();
    await user.click(browser.getByRole("button", { name: "删除" }));
    const confirm = within(await screen.findByRole("dialog", { name: "删除这份快照？" }));
    await user.click(confirm.getByRole("button", { name: "删除快照" }));
    expect(await screen.findByText(/已删除快照/)).toBeVisible();
    expect(writes).toBe(1);
    expect(reads).toBe(1);
    const oldBrowser = screen.queryByRole("region", { name: "快照 " + nightly.name });
    const oldDelete = oldBrowser && within(oldBrowser).queryByRole("button", { name: "删除" });
    if (oldDelete) expect(oldDelete).toBeDisabled();
    expect(screen.queryByRole("dialog", { name: "删除这份快照？" })).toBeNull();
    expect(screen.getByRole("button", { name: "核对快照列表" })).toBeEnabled();
  });
  it("checks the list without resending deletion after a lost receipt", async () => {
    serve();
    let writes = 0,
      reads = 0,
      applied = false;
    server.use(
      http.delete("/api/v1/snapshots/{snapshotId}", ({ params, response }) => {
        expect(params.snapshotId).toBe(nightly.id);
        writes++;
        if (!applied) {
          applied = true;
          return HttpResponse.error();
        }
        return response(404).json(apiError("not_found", "snapshot no longer exists"));
      }),
      http.get("/api/v1/spaces/{spaceId}/snapshots", ({ params, response }) => {
        if (params.spaceId === personal.id && applied) {
          reads++;
          return response(200).json({ items: [manual] });
        }
      }),
    );
    const { user, browser } = await open();
    await user.click(browser.getByRole("button", { name: "删除" }));
    const confirm = within(await screen.findByRole("dialog", { name: "删除这份快照？" }));
    await user.click(confirm.getByRole("button", { name: "删除快照" }));
    await waitFor(() => expect(writes).toBe(1));
    expect(await screen.findByText(/无法确认.*操作结果/)).toBeVisible();
    expect(screen.queryByRole("dialog", { name: "删除这份快照？" })).toBeNull();
    expect(browser.getByRole("button", { name: "删除" })).toBeDisabled();
    expect(reads).toBe(0);
    const nav = within(screen.getByRole("navigation", { name: "备份中心导航" }));
    await user.click(nav.getByRole("button", { name: "概览" }));
    await user.click(nav.getByRole("button", { name: "快照" }));
    const reopened = within(await screen.findByRole("region", { name: "快照 " + nightly.name }));
    expect(reopened.getByRole("button", { name: "删除" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "核对快照列表" }));
    expect(await screen.findByText("当前列表已没有这份快照")).toBeVisible();
    expect(reads).toBe(1);
    expect(writes).toBe(1);
    expect(screen.queryByText(/已删除快照/)).toBeNull();
    expect(
      within(await screen.findByRole("region", { name: "快照 " + manual.name })).getByRole("button", { name: "删除" }),
    ).toBeEnabled();
  });
  it.each(["delete", "keep"])("checks a lost %s receipt without waiting for the schedule", async (action) => {
    serve();
    let writes = 0,
      reads = 0,
      applied = false;
    const keptSnapshot: Snapshot = { ...nightly, origin: "manual" };
    let scheduleReads = 0;
    let releaseSchedule = () => {};
    const held = new Promise<void>((resolve) => {
      releaseSchedule = resolve;
    });
    server.use(
      http.get("/api/v1/spaces/{spaceId}/snapshot-schedule", async ({ params, response }) => {
        if (params.spaceId !== personal.id) return;
        if (applied) {
          scheduleReads++;
          await held;
        }
        return response(200).json(schedule(personal));
      }),
      http.post("/api/v1/snapshots/{snapshotId}/keep", ({ params }) => {
        expect(action).toBe("keep");
        expect(params.snapshotId).toBe(nightly.id);
        writes++;
        applied = true;
        return HttpResponse.error();
      }),
      http.delete("/api/v1/snapshots/{snapshotId}", ({ params, response }) => {
        expect(action).toBe("delete");
        expect(params.snapshotId).toBe(nightly.id);
        writes++;
        if (!applied) {
          applied = true;
          return HttpResponse.error();
        }
        return response(404).json(apiError("not_found", "snapshot no longer exists"));
      }),
      http.get("/api/v1/spaces/{spaceId}/snapshots", ({ params, response }) => {
        if (params.spaceId === personal.id && applied) {
          reads++;
          return response(200).json({ items: action === "keep" ? [keptSnapshot, manual] : [manual] });
        }
      }),
    );
    const { user, browser } = await open();
    if (action === "keep") {
      await user.click(browser.getByRole("button", { name: "长期保留" }));
    } else {
      await user.click(browser.getByRole("button", { name: "删除" }));
      const confirm = within(await screen.findByRole("dialog", { name: "删除这份快照？" }));
      await user.click(confirm.getByRole("button", { name: "删除快照" }));
    }
    await waitFor(() => expect(writes).toBe(1));
    expect(await screen.findByText(/无法确认.*操作结果/)).toBeVisible();
    expect(screen.queryByRole("dialog", { name: "删除这份快照？" })).toBeNull();
    expect(browser.getByRole("button", { name: action === "keep" ? "长期保留" : "删除" })).toBeDisabled();
    expect(reads).toBe(0);
    const nav = within(screen.getByRole("navigation", { name: "备份中心导航" }));
    await user.click(nav.getByRole("button", { name: "概览" }));
    await user.click(nav.getByRole("button", { name: "快照" }));
    const reopened = within(await screen.findByRole("region", { name: "快照 " + nightly.name }));
    expect(reopened.getByRole("button", { name: action === "keep" ? "长期保留" : "删除" })).toBeDisabled();
    try {
      await user.click(screen.getByRole("button", { name: "核对快照列表" }));

      expect(
        await screen.findByText(action === "keep" ? "当前快照已标为长期保留" : "当前列表已没有这份快照"),
      ).toBeVisible();
      expect(scheduleReads).toBe(0);
    } finally {
      releaseSchedule();
    }
    expect(reads).toBe(1);
    expect(writes).toBe(1);
    if (action === "keep") {
      const kept = within(await screen.findByRole("region", { name: "快照 " + nightly.name }));
      expect(kept.queryByRole("button", { name: "长期保留" })).toBeNull();
    } else {
      expect(screen.queryByRole("region", { name: "快照 " + nightly.name })).toBeNull();
      expect(
        within(await screen.findByRole("region", { name: "快照 " + manual.name })).getByRole("button", {
          name: "删除",
        }),
      ).toBeEnabled();
    }
    expect(screen.queryByText(/已删除快照|已保留这份快照/)).toBeNull();
  });
  it("keeps the confirmation usable after an explicit refusal", async () => {
    serve();
    let writes = 0;
    server.use(
      http.delete("/api/v1/snapshots/{snapshotId}", () => {
        writes++;
        return HttpResponse.json(apiError("forbidden", "refused"), { status: 403 });
      }),
    );
    const { user, browser } = await open();
    await user.click(browser.getByRole("button", { name: "删除" }));
    const confirm = within(await screen.findByRole("dialog", { name: "删除这份快照？" }));
    await user.click(confirm.getByRole("button", { name: "删除快照" }));
    expect(await confirm.findByRole("button", { name: "删除快照" })).toBeEnabled();
    expect(writes).toBe(1);
    expect(screen.queryByRole("button", { name: "核对快照列表" })).toBeNull();
  });

  it("uses a matching keep receipt and fresh list without leaving a warning", async () => {
    serve();
    let kept = false;
    const keptSnapshot: Snapshot = { ...nightly, origin: "manual" };
    server.use(
      http.post("/api/v1/snapshots/{snapshotId}/keep", ({ response }) => {
        kept = true;
        return response(200).json(keptSnapshot);
      }),
      http.get("/api/v1/spaces/{spaceId}/snapshots", ({ params, response }) => {
        if (kept && params.spaceId === personal.id) return response(200).json({ items: [keptSnapshot, manual] });
      }),
    );
    const { user, browser } = await open();
    await user.click(browser.getByRole("button", { name: "长期保留" }));
    expect(await screen.findByText(/已保留这份快照/)).toBeVisible();
    await waitFor(() => expect(browser.queryByRole("button", { name: "长期保留" })).toBeNull());
    expect(screen.queryByRole("button", { name: "核对快照列表" })).toBeNull();
    expect(browser.getByRole("button", { name: "删除" })).toBeEnabled();
  });
  it.each([
    { label: "incomplete HTTP 200", status: 200, partial: true },
    { label: "full HTTP 202", status: 202, partial: false },
  ])("does not confirm keep with $label and only checks the list", async ({ status, partial }) => {
    serve();
    const keptSnapshot: Snapshot = { ...nightly, origin: "manual" };
    let writes = 0;
    let checks = 0;
    server.use(
      http.post("/api/v1/snapshots/{snapshotId}/keep", ({ response }) => {
        writes++;
        const { id, spaceId, origin } = keptSnapshot;
        return response.untyped(HttpResponse.json(partial ? { id, spaceId, origin } : keptSnapshot, { status }));
      }),
      http.get("/api/v1/spaces/{spaceId}/snapshots", ({ params, response }) => {
        if (writes && params.spaceId === personal.id) {
          checks++;
          return response(200).json({ items: [keptSnapshot, manual] });
        }
      }),
    );
    const { user, browser } = await open();
    await user.click(browser.getByRole("button", { name: "长期保留" }));
    expect(await screen.findByText(/无法确认.*操作结果/)).toBeVisible();
    expect(screen.queryByText(/已保留这份快照/)).toBeNull();
    expect(writes).toBe(1);
    expect(checks).toBe(0);

    await user.click(screen.getByRole("button", { name: "核对快照列表" }));
    expect(await screen.findByText("当前快照已标为长期保留")).toBeVisible();
    expect(screen.queryByText(/已保留这份快照/)).toBeNull();
    expect(writes).toBe(1);
    expect(checks).toBe(1);
    expect(browser.queryByRole("button", { name: "长期保留" })).toBeNull();
  });

  it("does not treat an undocumented nominal success as a deletion receipt", async () => {
    serve();
    let writes = 0;
    server.use(
      http.delete("/api/v1/snapshots/{snapshotId}", () => {
        writes++;
        return HttpResponse.json(apiError("unexpected", "no deletion receipt"), { status: 200 });
      }),
    );
    const { user, browser } = await open();
    await user.click(browser.getByRole("button", { name: "删除" }));
    const confirm = within(await screen.findByRole("dialog", { name: "删除这份快照？" }));
    await user.click(confirm.getByRole("button", { name: "删除快照" }));
    expect(await screen.findByText(/无法确认.*操作结果/)).toBeVisible();
    expect(screen.queryByText(/已删除快照/)).toBeNull();
    expect(writes).toBe(1);
  });
  it("accepts only a same-space read before a fresh, manually confirmed attempt", async () => {
    serve();
    let writes = 0;
    let reads = 0;
    server.use(
      http.delete("/api/v1/snapshots/{snapshotId}", ({ response }) => {
        writes++;
        return writes === 1 ? HttpResponse.error() : response(204).empty();
      }),
      http.get("/api/v1/spaces/{spaceId}/snapshots", ({ params, response }) => {
        if (params.spaceId === personal.id && writes) {
          reads++;
          if (reads === 1) return response(200).json({ items: [{ ...nightly, spaceId: shared.id }] });
          if (reads === 2)
            return new Response(JSON.stringify({ items: [{ ...nightly, id: undefined }] }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          return response(200).json({ items: writes === 1 ? [nightly, manual] : [manual] });
        }
      }),
    );
    const { user, browser } = await open();
    await user.click(browser.getByRole("button", { name: "删除" }));
    await user.click(
      within(await screen.findByRole("dialog", { name: "删除这份快照？" })).getByRole("button", { name: "删除快照" }),
    );
    expect(await screen.findByText(/无法确认.*操作结果/)).toBeVisible();
    await user.click(screen.getByRole("button", { name: "核对快照列表" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "核对快照列表" })).toBeEnabled());
    expect(reads).toBe(1);
    expect(writes).toBe(1);
    expect(screen.queryByText("当前列表已没有这份快照")).toBeNull();
    await user.click(screen.getByRole("button", { name: "核对快照列表" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "核对快照列表" })).toBeEnabled());
    expect(reads).toBe(2);
    expect(writes).toBe(1);
    expect(screen.queryByText("当前列表已没有这份快照")).toBeNull();
    await user.click(screen.getByRole("button", { name: "核对快照列表" }));
    expect(await screen.findByText(/当前列表仍显示原状态/)).toBeVisible();
    expect(writes).toBe(1);
    expect(screen.queryByRole("dialog", { name: "删除这份快照？" })).toBeNull();
    const fresh = within(await screen.findByRole("region", { name: "快照 " + nightly.name }));
    await user.click(fresh.getByRole("button", { name: "删除" }));
    expect(writes).toBe(1);
    await user.click(
      within(await screen.findByRole("dialog", { name: "删除这份快照？" })).getByRole("button", { name: "删除快照" }),
    );
    expect(await screen.findByText(/已删除快照/)).toBeVisible();
    expect(writes).toBe(2);
  });

  it("brings the overview up to date with the list read after a deletion", async () => {
    serve({ snapshots: [nightly, familyShot] });
    let deleted = false;
    server.use(
      http.delete("/api/v1/snapshots/{snapshotId}", ({ response }) => {
        deleted = true;
        return response(204).empty();
      }),
      http.get("/api/v1/spaces/{spaceId}/snapshots", ({ params, response }) => {
        if (deleted && params.spaceId === personal.id) return response(200).json({ items: [] });
      }),
    );
    const { user } = await open();
    const nav = within(screen.getByRole("navigation", { name: "备份中心导航" }));
    await user.click(nav.getByRole("button", { name: "概览" }));
    expect(await within(screen.getByRole("region", { name: "保护状态" })).findByText("共 2 份快照")).toBeVisible();
    await user.click(nav.getByRole("button", { name: "快照" }));
    await user.click(
      within(await screen.findByRole("region", { name: "快照 " + nightly.name })).getByRole("button", { name: "删除" }),
    );
    await user.click(
      within(await screen.findByRole("dialog", { name: "删除这份快照？" })).getByRole("button", { name: "删除快照" }),
    );
    await waitFor(() => expect(screen.queryByRole("region", { name: "快照 " + nightly.name })).toBeNull());
    await user.click(nav.getByRole("button", { name: "概览" }));
    expect(await within(screen.getByRole("region", { name: "保护状态" })).findByText("共 1 份快照")).toBeVisible();
  });

  it("drops the unread-list notice once any later list shows the deletion", async () => {
    serve();
    let deleted = false;
    let reads = 0;
    server.use(
      http.delete("/api/v1/snapshots/{snapshotId}", ({ response }) => {
        deleted = true;
        return response(204).empty();
      }),
      http.get("/api/v1/spaces/{spaceId}/snapshots", ({ params, response }) => {
        if (!deleted || params.spaceId !== personal.id) return;
        reads++;
        if (reads === 1) return HttpResponse.json(apiError("unavailable"), { status: 503 });
        return response(200).json({ items: [manual] });
      }),
    );
    const { user, browser } = await open();
    await user.click(browser.getByRole("button", { name: "删除" }));
    await user.click(
      within(await screen.findByRole("dialog", { name: "删除这份快照？" })).getByRole("button", { name: "删除快照" }),
    );
    expect(await screen.findByRole("button", { name: "核对快照列表" })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "刷新快照" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "核对快照列表" })).toBeNull());
    expect(reads).toBe(2);
  });

  it("says why the service failed an operation it cannot confirm", async () => {
    serve();
    server.use(
      http.delete("/api/v1/snapshots/{snapshotId}", () =>
        HttpResponse.json(apiError("volume_unavailable"), { status: 423 }),
      ),
    );
    const { user, browser } = await open();
    await user.click(browser.getByRole("button", { name: "删除" }));
    await user.click(
      within(await screen.findByRole("dialog", { name: "删除这份快照？" })).getByRole("button", { name: "删除快照" }),
    );
    expect(await screen.findByText(/无法确认.*操作结果。数据卷当前不可用/)).toBeVisible();
  });
});
