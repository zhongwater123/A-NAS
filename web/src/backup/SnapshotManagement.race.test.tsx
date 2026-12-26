import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { expect, it, vi } from "vitest";

import { manual, nightly, owner, personal, serve } from "../test/backupCenter";
import { deferred } from "../test/deferred";
import { http, server } from "../test/server";
import * as api from "./api";
import { BackupCenter } from "./BackupCenter";

it.each(["writing", "unknown"] as const)(
  "does not let an older keep verification overwrite a newer %s deletion",
  async (state) => {
    const keepRead = deferred();
    const deleteReceipt = deferred();
    const kept = { ...nightly, origin: "manual" } as const;
    const reads = vi.spyOn(api, "listSnapshots");
    let keepPosts = 0;
    let deletePosts = 0;
    let readsAfterKeep = 0;
    serve();
    server.use(
      http.post("/api/v1/snapshots/{snapshotId}/keep", ({ params, response }) => {
        expect(params.snapshotId).toBe(nightly.id);
        keepPosts++;
        return response(200).json(kept);
      }),
      http.delete("/api/v1/snapshots/{snapshotId}", async ({ params }) => {
        expect(params.snapshotId).toBe(nightly.id);
        deletePosts++;
        await deleteReceipt.promise;
        return HttpResponse.error();
      }),
      http.get("/api/v1/spaces/{spaceId}/snapshots", async ({ params, response }) => {
        if (params.spaceId !== personal.id || !keepPosts) return;
        readsAfterKeep++;
        if (readsAfterKeep === 1) {
          await keepRead.promise;
          return response(200).json({ items: [kept, manual] });
        }
        return response(200).json({ items: deletePosts ? [manual] : [kept, manual] });
      }),
    );
    const user = userEvent.setup();
    render(<BackupCenter userId={owner} isAdmin />);
    try {
      await user.click(
        within(await screen.findByRole("navigation", { name: "备份中心导航" })).getByRole("button", { name: "快照" }),
      );
      const browser = within(await screen.findByRole("region", { name: `快照 ${nightly.name}` }));
      const before = reads.mock.calls.length;
      await user.click(browser.getByRole("button", { name: "长期保留" }));
      expect(await screen.findByText(/已保留这份快照/)).toBeVisible();
      await waitFor(() => expect(readsAfterKeep).toBe(1));
      const old = reads.mock.results[before]?.value;
      expect(old).toBeTruthy();
      expect(browser.getByRole("button", { name: "删除" })).toBeDisabled();

      await user.click(screen.getByRole("button", { name: "刷新快照" }));
      await waitFor(() => expect(readsAfterKeep).toBe(2));
      await waitFor(() => expect(browser.queryByRole("button", { name: "长期保留" })).toBeNull());
      expect(browser.getByRole("button", { name: "删除" })).toBeEnabled();

      await user.click(browser.getByRole("button", { name: "删除" }));
      const confirm = within(await screen.findByRole("dialog", { name: "删除这份快照？" }));
      await user.click(confirm.getByRole("button", { name: "删除快照" }));
      await waitFor(() => expect(deletePosts).toBe(1));
      expect(confirm.getByRole("button", { name: "正在删除…" })).toBeDisabled();
      if (state === "unknown") {
        deleteReceipt.resolve();
        expect(await screen.findByText(/无法确认.*操作结果/)).toBeVisible();
      }

      await act(async () => {
        keepRead.resolve();
        await old;
      });
      if (state === "writing") {
        expect(confirm.getByRole("button", { name: /正在删除|删除快照/ })).toBeDisabled();
        expect(screen.queryByRole("button", { name: "核对快照列表", hidden: true })).toBeNull();
        deleteReceipt.resolve();
        expect(await screen.findByText(/无法确认.*操作结果/)).toBeVisible();
      } else {
        expect(screen.getByText(/无法确认.*操作结果/)).toBeVisible();
      }
      expect(screen.queryByText(/操作已确认，快照列表尚未确认更新/)).toBeNull();
      expect(browser.getByRole("button", { name: "删除" })).toBeDisabled();
      await user.click(screen.getByRole("button", { name: "核对快照列表" }));
      expect(await screen.findByText("当前列表已没有这份快照")).toBeVisible();
      expect(keepPosts).toBe(1);
      expect(deletePosts).toBe(1);
      expect(readsAfterKeep).toBe(3);
    } finally {
      keepRead.resolve();
      deleteReceipt.resolve();
      reads.mockRestore();
    }
  },
);

it("ignores an older list that predates a newly scheduled snapshot when settling its deletion", async () => {
  const older = deferred();
  const checking = deferred();
  const reads = vi.spyOn(api, "listSnapshots");
  const recent = {
    ...nightly,
    id: "snapshot:newly-scheduled",
    name: "新定时快照",
    createdAt: new Date(Date.parse(nightly.createdAt) + 1_000).toISOString(),
  };
  let refreshing = false;
  let refreshReads = 0;
  let deletes = 0;
  serve();
  server.use(
    http.delete("/api/v1/snapshots/{snapshotId}", ({ params, response }) => {
      expect(params.snapshotId).toBe(recent.id);
      deletes++;
      return response(204).empty();
    }),
    http.get("/api/v1/spaces/{spaceId}/snapshots", async ({ params, response }) => {
      if (params.spaceId !== personal.id || !refreshing) return;
      refreshReads++;
      if (deletes) {
        await checking.promise;
        return response(200).json({ items: [nightly, manual] });
      }
      if (refreshReads === 1) {
        await older.promise;
        return response(200).json({ items: [nightly, manual] });
      }
      return response(200).json({ items: [recent, nightly, manual] });
    }),
  );
  const user = userEvent.setup();
  render(<BackupCenter userId={owner} isAdmin />);
  try {
    await user.click(
      within(await screen.findByRole("navigation", { name: "备份中心导航" })).getByRole("button", { name: "快照" }),
    );
    await screen.findByRole("region", { name: `快照 ${nightly.name}` });
    refreshing = true;
    const before = reads.mock.calls.length;
    await user.click(screen.getByRole("button", { name: "刷新快照" }));
    await waitFor(() => expect(refreshReads).toBe(1));
    const old = reads.mock.results[before]?.value;
    expect(old).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "刷新快照" }));
    await waitFor(() => expect(refreshReads).toBe(2));
    await user.click(await screen.findByRole("option", { name: /新定时快照/ }));
    const browser = within(await screen.findByRole("region", { name: `快照 ${recent.name}` }));
    await user.click(browser.getByRole("button", { name: "删除" }));
    const confirm = within(await screen.findByRole("dialog", { name: "删除这份快照？" }));
    await user.click(confirm.getByRole("button", { name: "删除快照" }));
    expect(await screen.findByText(/已删除快照“新定时快照”/)).toBeVisible();
    await waitFor(() => expect(refreshReads).toBe(3));
    expect(browser.getByRole("button", { name: "删除" })).toBeDisabled();
    await act(async () => {
      older.resolve();
      await old;
    });
    expect(screen.getByRole("option", { name: /新定时快照/ })).toBeVisible();
    expect(browser.getByRole("button", { name: "删除" })).toBeDisabled();
    expect(screen.getByText(/操作已确认，快照列表尚未确认更新/)).toBeVisible();
    expect(deletes).toBe(1);
    checking.resolve();
    await waitFor(() => expect(screen.queryByRole("option", { name: /新定时快照/ })).toBeNull());
    expect(screen.queryByText(/操作已确认，快照列表尚未确认更新/)).toBeNull();
    expect(deletes).toBe(1);
    expect(refreshReads).toBe(3);
  } finally {
    older.resolve();
    checking.resolve();
    reads.mockRestore();
  }
});
