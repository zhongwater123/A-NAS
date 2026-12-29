import { focusManager, onlineManager } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { describe, expect, it, vi } from "vitest";

import type { Volume } from "../api.generated";
import { announceRestored } from "../files/changes";
import {
  familyShot,
  folder,
  hoursAgo,
  liveDocs,
  manual,
  nightly,
  owner,
  personal,
  plan,
  serve,
  shared,
  viewed,
} from "../test/backupCenter";
import { type Restore, restores, schedule, scheduleSaves } from "../test/handlers/backup";
import { apiError, http, server } from "../test/server";
import type { RemovedEntry, Snapshot, SnapshotEntry, SnapshotMatch, SnapshotSchedule } from "./api";
import * as backupAPI from "./api";
import { BackupCenter } from "./BackupCenter";
import { diskCoverage } from "./OverviewPage";

// serveSchedules serves the backup center with schedules and returns the
// settings saved to them.
function serveSchedules(schedules: SnapshotSchedule[]) {
  const saves = scheduleSaves(schedules);
  serve({ schedules });
  server.use(saves.handler);
  return saves.sent;
}

describe("BackupCenter", () => {
  it.each([true, false])("reads snapshot directories on a reachable NAS (browser online: %s)", async (online) => {
    const browsed: string[] = [];
    const posted: string[] = [];
    serve();
    server.use(
      http.get("/api/v1/snapshots/{snapshotId}/entries", ({ params, query, response }) => {
        expect(params.snapshotId).toBe(nightly.id);
        const parent = query.get("parentId") ?? "";
        browsed.push(parent);
        if (parent === folder.id && browsed.filter((id) => id === folder.id).length === 1) {
          return response.untyped(Response.json(apiError("volume_unavailable"), { status: 503 }));
        }
        return response(200).json({ items: parent === folder.id ? [plan] : [folder] });
      }),
      http.post("/api/v1/snapshots/{snapshotId}/entries/{entryId}/restore", ({ request, response }) => {
        posted.push(request.url);
        return response.untyped(Response.json(apiError("request_failed"), { status: 409 }));
      }),
    );
    const user = userEvent.setup();
    const wasOnline = onlineManager.isOnline();
    const view = render(<BackupCenter userId={owner} isAdmin />);
    try {
      await screen.findByRole("heading", { name: "共享空间还没有开启定时快照" });
      const nav = within(screen.getByRole("navigation", { name: "备份中心导航" }));
      await act(async () => onlineManager.setOnline(online));
      await user.click(nav.getByRole("button", { name: "快照" }));
      await waitFor(() => expect(browsed).toEqual([""]));
      const browser = within(await screen.findByRole("region", { name: `快照 ${nightly.name}` }));
      await user.click(await browser.findByRole("button", { name: folder.name }));
      await waitFor(() => expect(browsed).toEqual(["", folder.id]));
      expect(await browser.findByRole("alert")).toBeVisible();
      expect(browser.queryByRole("button", { name: `恢复 ${plan.name}` })).toBeNull();
      await user.click(browser.getByRole("button", { name: "重试读取" }));
      expect(await browser.findByRole("button", { name: `恢复 ${plan.name}` })).toBeEnabled();
      expect(browsed).toEqual(["", folder.id, folder.id]);
      expect(posted).toEqual([]);
    } finally {
      view.unmount();
      onlineManager.setOnline(wasOnline);
    }
  });

  it("loads backup status from a reachable LAN while the browser reports offline", async () => {
    serve();
    const listed = vi.spyOn(backupAPI, "listSnapshots");
    const schedules = vi.spyOn(backupAPI, "getSchedule");
    const online = onlineManager.isOnline();
    onlineManager.setOnline(false);
    const view = render(<BackupCenter userId={owner} isAdmin />);
    try {
      expect(await screen.findByRole("heading", { name: "共享空间还没有开启定时快照" })).toBeInTheDocument();
      const spaces = [personal.id, shared.id].sort();
      expect(listed.mock.calls.map(([id]) => id).sort()).toEqual(spaces);
      expect(schedules.mock.calls.map(([id]) => id).sort()).toEqual(spaces);
    } finally {
      view.unmount();
      onlineManager.setOnline(online);
    }
  });

  it("does not reread fresh snapshots when returning to the browser tab", async () => {
    serve();
    const reads = vi.spyOn(backupAPI, "listSnapshots");
    try {
      render(<BackupCenter userId={owner} isAdmin />);
      await screen.findByRole("heading", { name: "共享空间还没有开启定时快照" });
      expect(reads).toHaveBeenCalledTimes(2);
      await act(async () => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
      });
      expect(reads).toHaveBeenCalledTimes(2);
    } finally {
      reads.mockRestore();
      focusManager.setFocused(undefined);
    }
  });

  it("cancels polling when minimized and reloads on return", async () => {
    serve();
    const signals: AbortSignal[] = [];
    server.use(
      http.get("/api/v1/spaces/{spaceId}/snapshots", async ({ request, response }) => {
        signals.push(request.signal);
        if (signals.length === 1)
          await new Promise<void>((resolve) => {
            request.signal.addEventListener("abort", () => resolve(), { once: true });
          });
        return response(200).json({ items: [] });
      }),
    );
    const frame = (hidden: boolean) => (
      <div data-window-id="backup" hidden={hidden}>
        <BackupCenter userId={owner} isAdmin />
      </div>
    );
    const { rerender } = render(frame(false));
    await waitFor(() => expect(signals.length).toBe(2));
    rerender(frame(true));
    await waitFor(() => expect(signals[0].aborted).toBe(true));
    rerender(frame(false));
    await waitFor(() => expect(signals.length).toBe(4));
  });
  it("retries the initial space list in the same window and keeps the selected page and access rules", async () => {
    const reads = vi.fn();
    const loadedSchedules = vi.fn();
    let release = () => {};
    const recovered = new Promise<void>((resolve) => {
      release = resolve;
    });
    serve({ schedules: [schedule(personal), schedule(shared, { canManage: false })] });
    server.use(
      http.untyped.get(window.location.origin + "/api/v1/spaces", async () => {
        reads();
        if (reads.mock.calls.length === 1) {
          return Response.json(apiError("request_failed"), { status: 503 });
        }
        await recovered;
        return Response.json({ items: [viewed, shared, personal] });
      }),
      http.get("/api/v1/spaces/{spaceId}/snapshot-schedule", ({ params }) => {
        loadedSchedules(params.spaceId);
      }),
    );
    const user = userEvent.setup();
    render(<BackupCenter userId={owner} isAdmin={false} />);
    try {
      await screen.findByText("请求失败，请稍后重试");
      const nav = screen.getByRole("navigation", { name: "备份中心导航" });
      await user.click(within(nav).getByRole("button", { name: "找回文件" }));
      expect(screen.getByRole("main")).toHaveTextContent("请求失败，请稍后重试");
      expect(reads).toHaveBeenCalledOnce();
      expect(loadedSchedules).not.toHaveBeenCalled();

      await user.click(screen.getByRole("button", { name: "重试" }));
      await waitFor(() => expect(reads).toHaveBeenCalledTimes(2));
      expect(screen.getByRole("main")).toHaveTextContent("正在读取空间…");
      expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
      const schedules = within(nav).getByRole("button", { name: "定时快照" });
      await user.click(schedules);
      expect(schedules).toHaveAttribute("aria-current", "page");
      release();

      expect(await screen.findByRole("heading", { name: "定时快照" })).toBeVisible();
      const personalCard = await screen.findByRole("region", { name: "个人空间的定时快照" });
      const sharedCard = await screen.findByRole("region", { name: "共享空间的定时快照" });
      expect(await within(personalCard).findByRole("switch", { name: "开启个人空间的定时快照" })).toBeEnabled();
      expect(await within(sharedCard).findByRole("switch")).toBeDisabled();
      expect(screen.queryByText(/alice/)).toBeNull();
      expect(screen.queryByText("请求失败，请稍后重试")).toBeNull();
      await waitFor(() =>
        expect(loadedSchedules.mock.calls.map(([id]) => id).sort()).toEqual([personal.id, shared.id]),
      );
      expect(reads).toHaveBeenCalledTimes(2);
    } finally {
      release();
    }
  });

  it.each(["old success while the new read waits", "old failure after the new read"] as const)(
    "ignores a retry from a closed Backup Center (%s)",
    async (ordering) => {
      const listSpaces = vi.spyOn(await import("../files/api"), "listSpaces");
      const schedules = vi.fn();
      const stale = { ...personal, id: "space:stale" };
      let requests = 0;
      let releaseOld = () => {};
      let releaseCurrent = () => {};
      const heldOld = new Promise<void>((resolve) => {
        releaseOld = resolve;
      });
      const heldCurrent = new Promise<void>((resolve) => {
        releaseCurrent = resolve;
      });
      serve();
      server.use(
        http.untyped.get(window.location.origin + "/api/v1/spaces", async () => {
          switch (++requests) {
            case 1:
              return Response.json(apiError("request_failed"), { status: 503 });
            case 2:
              await heldOld;
              return ordering === "old success while the new read waits"
                ? Response.json({ items: [stale] })
                : Response.json(apiError("request_failed"), { status: 503 });
            default:
              await heldCurrent;
              return Response.json({ items: [personal, shared] });
          }
        }),
        http.get("/api/v1/spaces/{spaceId}/snapshot-schedule", ({ params }) => {
          schedules(params.spaceId);
        }),
      );
      const user = userEvent.setup();
      const { unmount } = render(<BackupCenter userId={owner} isAdmin />);
      try {
        await user.click(await screen.findByRole("button", { name: "重试" }));
        await waitFor(() => expect(requests).toBe(2));
        unmount();
        render(<BackupCenter userId={owner} isAdmin />);
        await waitFor(() => expect(requests).toBe(3));

        const settleOld = () =>
          act(async () => {
            releaseOld();
            await listSpaces.mock.results[1]?.value.catch(() => undefined);
          });
        if (ordering === "old success while the new read waits") {
          await settleOld();
          expect(screen.getByRole("main")).toHaveTextContent("正在读取空间…");
          expect(schedules).not.toHaveBeenCalled();
        }

        releaseCurrent();
        expect(await screen.findByRole("region", { name: "个人空间" })).toBeVisible();
        expect(await screen.findByRole("region", { name: "共享空间" })).toBeVisible();
        if (ordering === "old failure after the new read") await settleOld();
        expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
        expect(screen.queryByText("请求失败，请稍后重试")).toBeNull();
        await waitFor(() => expect(schedules.mock.calls.map(([id]) => id).sort()).toEqual([personal.id, shared.id]));
        expect(requests).toBe(3);
      } finally {
        releaseOld();
        releaseCurrent();
      }
    },
  );

  it("sums up how each of the user's own spaces is protected", async () => {
    serve();
    const user = userEvent.setup();
    render(<BackupCenter userId={owner} isAdmin />);
    expect(await screen.findByRole("heading", { name: "共享空间还没有开启定时快照" })).toBeTruthy();
    const personalCard = await screen.findByRole("region", { name: "个人空间" });
    await waitFor(() => expect(within(personalCard).getByText("定时 · 每天 03:00")).toBeTruthy());
    expect(within(personalCard).getByText("共 2 份快照")).toBeTruthy();
    const sharedCard = screen.getByRole("region", { name: "共享空间" });
    expect(within(sharedCard).getByText("未开启定时快照")).toBeTruthy();
    // A space viewed through Administrative Viewing Mode is not managed here.
    expect(screen.queryByText(/alice/)).toBeNull();
    // What snapshots cannot do is said beside the status, not below the fold.
    const coverage = screen.getByRole("region", { name: "能防范什么" });
    expect(within(coverage).getByRole("note", { name: "快照不是备份" }).textContent).toContain(
      "快照和文件保存在同一个数据卷上",
    );
    // With a space unprotected, turning it on comes first and opens that space.
    const hero = screen.getByRole("region", { name: "保护状态" });
    await user.click(within(hero).getByRole("button", { name: "开启定时快照" }));
    expect(await screen.findByRole("heading", { name: "定时快照" })).toBeTruthy();
  });

  it("says what a failed disk takes from the data volume, and where to put in a missing disk", async () => {
    const data: Volume = { id: "volume:data", diskIds: ["disk:a", "disk:b"], layout: "mirror", state: "available" };
    const volumes = [data];
    serve({ volumes });
    const openStorage = vi.fn();
    const user = userEvent.setup();
    const { unmount } = render(<BackupCenter userId={owner} isAdmin onOpenStorage={openStorage} />);
    const disk = await screen.findByRole("note", { name: "快照不是备份" });
    await waitFor(() => expect(disk.textContent).toContain("一块硬盘损坏已防护"));
    expect(disk.textContent).toContain("两块硬盘都坏时");
    expect(within(disk).queryByRole("button", { name: "更换硬盘" })).toBeNull();
    unmount();

    volumes[0] = { ...data, state: "degraded", missingDisks: [{ id: "disk:b" }] };
    render(<BackupCenter userId={owner} isAdmin onOpenStorage={openStorage} />);
    const degraded = await screen.findByRole("note", { name: "快照不是备份" });
    await waitFor(() => expect(degraded.textContent).toContain("缺少一块硬盘"));
    await user.click(within(degraded).getByRole("button", { name: "更换硬盘" }));
    expect(openStorage).toHaveBeenCalledOnce();
  });

  it("stops calling a mirror protected once the volume can no longer be read", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      serve({ volumes: [{ id: "volume:data", diskIds: ["disk:a", "disk:b"], layout: "mirror", state: "available" }] });
      render(<BackupCenter userId={owner} isAdmin />);
      const disk = await screen.findByRole("note", { name: "快照不是备份" });
      await waitFor(() => expect(disk.textContent).toContain("一块硬盘损坏已防护"));
      server.use(
        http.get("/api/v1/volumes", ({ response }) =>
          response.untyped(Response.json(apiError("request_failed"), { status: 503 })),
        ),
      );
      await act(() => vi.advanceTimersByTimeAsync(60_000));
      await waitFor(() => expect(disk.textContent).not.toContain("已防护"));
      expect(disk.textContent).toContain("快照和文件保存在同一个数据卷上");
    } finally {
      vi.useRealTimers();
    }
  });

  const tomorrow = new Date(2026, 9, 13, 3).toISOString();
  it("does not call files recoverable before the first snapshot, and offers to take it", async () => {
    const snapshots: Snapshot[] = [];
    serve({
      snapshots,
      schedules: [
        schedule(personal, { enabled: true, nextRunAt: tomorrow }),
        schedule(shared, { enabled: true, nextRunAt: tomorrow }),
      ],
    });
    server.use(
      http.post("/api/v1/spaces/{spaceId}/snapshots", async ({ params, request, response }) => {
        const taken = { ...manual, id: "snapshot:first", spaceId: params.spaceId, name: (await request.json()).name };
        snapshots.push(taken);
        return response(201).json(taken);
      }),
    );
    const user = userEvent.setup();
    render(<BackupCenter userId={owner} isAdmin />);
    expect(await screen.findByRole("heading", { name: "明天 03:00 拍第一份快照" })).toBeVisible();
    const hero = screen.getByRole("region", { name: "保护状态" });
    expect(within(hero).getByText("还没有快照")).toBeVisible();
    expect(within(hero).queryByText("防误删已开启")).toBeNull();

    // With the personal space's taken, only the shared space is still waiting.
    await user.click(within(hero).getByRole("button", { name: "立即创建快照" }));
    const dialog = await screen.findByRole("dialog", { name: "创建快照" });
    expect(within(dialog).getByText("个人空间")).toBeVisible();
    await user.click(within(dialog).getByRole("button", { name: "创建快照" }));
    expect(await within(hero).findByRole("heading", { name: "共享空间明天 03:00 拍第一份快照" })).toBeVisible();
    expect(within(hero).getByText("部分空间还没有快照")).toBeVisible();
    expect(within(screen.getByRole("region", { name: "能防范什么" })).queryByText("已防护")).toBeNull();
    await user.click(within(hero).getByRole("button", { name: "立即创建快照" }));
    expect(within(await screen.findByRole("dialog", { name: "创建快照" })).getByText("共享空间")).toBeVisible();
  });

  it("tells a member about the shared space's first snapshot without offering to take it", async () => {
    serve({
      snapshots: [nightly],
      schedules: [
        schedule(personal, { enabled: true, nextRunAt: tomorrow }),
        // The server leaves the time out when it has none to give.
        schedule(shared, { enabled: true, canManage: false }),
      ],
    });
    render(<BackupCenter userId={owner} isAdmin={false} />);
    expect(await screen.findByRole("heading", { name: "共享空间等待第一份快照" })).toBeVisible();
    const hero = screen.getByRole("region", { name: "保护状态" });
    expect(within(hero).queryByRole("button", { name: "立即创建快照" })).toBeNull();
    expect(within(hero).getByRole("button", { name: "找回文件" })).toBeVisible();
  });

  it.each([
    ["schedule only", false],
    ["snapshots and schedule", true],
  ] as const)("reports %s as unconfirmed and retries only the affected space", async (_case, snapshotsFail) => {
    const scheduleReads: string[] = [];
    const snapshotReads: string[] = [];
    let release!: () => void;
    const retry = new Promise<void>((resolve) => (release = resolve));
    serve();
    server.use(
      http.get("/api/v1/spaces/{spaceId}/snapshot-schedule", async ({ params, response }) => {
        scheduleReads.push(params.spaceId);
        if (params.spaceId !== shared.id) return;
        if (scheduleReads.filter((id) => id === shared.id).length === 1)
          return response.untyped(Response.json(apiError("request_failed"), { status: 503 }));
        await retry;
      }),
      http.get("/api/v1/spaces/{spaceId}/snapshots", ({ params, response }) => {
        snapshotReads.push(params.spaceId);
        if (
          snapshotsFail &&
          params.spaceId === shared.id &&
          snapshotReads.filter((id) => id === shared.id).length === 1
        )
          return response.untyped(Response.json(apiError("request_failed"), { status: 503 }));
      }),
    );
    const user = userEvent.setup();
    render(<BackupCenter userId={owner} isAdmin />);
    try {
      const hero = await screen.findByRole("region", { name: "保护状态" });
      expect(await within(hero).findByRole("heading", { name: "无法确认保护状态" })).toBeVisible();
      expect(hero).toHaveAttribute("aria-busy", "false");
      expect(within(hero).queryByText("防误删已开启")).toBeNull();
      expect(within(screen.getByRole("region", { name: "能防范什么" })).queryByText("已防护")).toBeNull();

      const personalCard = screen.getByRole("region", { name: "个人空间" });
      expect(within(personalCard).getByText("定时 · 每天 03:00")).toBeVisible();
      expect(within(personalCard).getByText("共 2 份快照")).toBeVisible();
      const sharedCard = screen.getByRole("region", { name: "共享空间" });
      expect(within(sharedCard).getByText(/无法读取定时快照设置/)).toBeVisible();
      expect(within(sharedCard).queryByText("未开启定时快照")).toBeNull();
      if (snapshotsFail) expect(within(sharedCard).getByText(/无法读取快照/)).toBeVisible();
      else expect(within(sharedCard).getByText("共 1 份快照")).toBeVisible();

      const retryButton = within(sharedCard).getByRole("button", { name: "重试读取共享空间的保护状态" });
      await user.click(retryButton);
      expect(retryButton).toBeDisabled();
      await waitFor(() => {
        const expected = [personal.id, shared.id, shared.id].sort();
        expect([...scheduleReads].sort()).toEqual(expected);
        expect([...snapshotReads].sort()).toEqual(expected);
      });
      const nav = screen.getByRole("navigation", { name: "备份中心导航" });
      expect(within(nav).getByRole("button", { name: "概览" })).toHaveAttribute("aria-current", "page");

      release();
      expect(await within(hero).findByRole("heading", { name: "共享空间还没有开启定时快照" })).toBeVisible();
      expect(within(sharedCard).getByText("未开启定时快照")).toBeVisible();
      expect(within(sharedCard).queryByRole("button", { name: "重试读取共享空间的保护状态" })).toBeNull();
    } finally {
      release();
    }
  });

  it.each(["概览", "外部备份"] as const)(
    "does not treat a cached enabled schedule as confirmed on %s after a failed refresh",
    async (page) => {
      let failShared = false;
      const sharedReads = vi.fn();
      serve({ schedules: [schedule(personal, { enabled: true }), schedule(shared, { enabled: true })] });
      server.use(
        http.get("/api/v1/spaces/{spaceId}/snapshot-schedule", ({ params, response }) => {
          if (params.spaceId !== shared.id) return;
          sharedReads();
          if (failShared) return response.untyped(Response.json(apiError("request_failed"), { status: 503 }));
        }),
      );
      const user = userEvent.setup();
      render(<BackupCenter userId={owner} isAdmin />);
      expect(await screen.findByRole("heading", { name: "误删、改坏的文件都能找回" })).toBeVisible();
      expect(within(screen.getByRole("region", { name: "能防范什么" })).getByText("已防护")).toBeVisible();
      const nav = screen.getByRole("navigation", { name: "备份中心导航" });
      await user.click(within(nav).getByRole("button", { name: "快照" }));
      await user.click(screen.getByRole("radio", { name: "共享空间" }));
      failShared = true;
      await user.click(screen.getByRole("button", { name: "刷新快照" }));
      await waitFor(() => expect(sharedReads).toHaveBeenCalledTimes(2));
      await user.click(within(nav).getByRole("button", { name: new RegExp(`^${page}`) }));

      if (page === "概览") {
        expect(await screen.findByRole("heading", { name: "无法确认保护状态" })).toBeVisible();
        expect(screen.queryByText("误删、改坏的文件都能找回")).toBeNull();
      } else {
        const advice = screen.getByRole("region", { name: "在此之前" });
        expect(await within(advice).findByText(/快照保护状态暂未确认/)).toBeVisible();
        expect(within(advice).queryByText(/每个空间都已开启定时快照/)).toBeNull();
        expect(within(advice).queryByRole("button", { name: "开启定时快照" })).toBeNull();
      }
      expect(within(nav).queryByText("2/2 个空间已开启定时快照")).toBeNull();
    },
  );

  it("lets the member retry a failed schedule read without leaving the schedules page", async () => {
    const scheduleReads: string[] = [];
    serve({ schedules: [schedule(personal, { enabled: true }), schedule(shared, { canManage: false })] });
    server.use(
      http.get("/api/v1/spaces/{spaceId}/snapshot-schedule", ({ params, response }) => {
        scheduleReads.push(params.spaceId);
        if (params.spaceId === shared.id && scheduleReads.filter((id) => id === shared.id).length === 1)
          return response.untyped(Response.json(apiError("request_failed"), { status: 503 }));
      }),
    );
    const user = userEvent.setup();
    render(<BackupCenter userId={owner} isAdmin={false} />);
    const nav = screen.getByRole("navigation", { name: "备份中心导航" });
    const tab = within(nav).getByRole("button", { name: "定时快照" });
    await user.click(tab);
    expect(await screen.findByText(/无法读取共享空间的定时快照设置/)).toBeVisible();
    expect(screen.queryByText("正在读取共享空间的设置…")).toBeNull();
    const personalCard = screen.getByRole("region", { name: "个人空间的定时快照" });
    expect(within(personalCard).getByRole("switch")).toBeEnabled();
    await user.click(screen.getByRole("button", { name: "重试读取共享空间的保护状态" }));

    const sharedCard = await screen.findByRole("region", { name: "共享空间的定时快照" });
    expect(await within(sharedCard).findByRole("switch")).toBeDisabled();
    expect(tab).toHaveAttribute("aria-current", "page");
    await waitFor(() => expect([...scheduleReads].sort()).toEqual([personal.id, shared.id, shared.id].sort()));
  });

  it("still reports an offline data volume and keeps the other space's known status", async () => {
    serve();
    server.use(
      http.get("/api/v1/spaces/{spaceId}/snapshots", ({ params, response }) => {
        if (params.spaceId === shared.id)
          return response.untyped(Response.json(apiError("volume_unavailable"), { status: 423 }));
      }),
    );
    render(<BackupCenter userId={owner} isAdmin />);
    expect(await screen.findByRole("heading", { name: "数据卷当前不可用" })).toBeVisible();
    const sharedCard = screen.getByRole("region", { name: "共享空间" });
    expect(within(sharedCard).getByText("数据卷离线")).toBeVisible();
    expect(within(sharedCard).getByRole("button", { name: "立即创建快照" })).toBeDisabled();
    const personalCard = screen.getByRole("region", { name: "个人空间" });
    expect(within(personalCard).getByText("定时 · 每天 03:00")).toBeVisible();
  });

  it("names a snapshot after the minute it is taken, unless the name was changed", async () => {
    const sent: string[] = [];
    serve();
    server.use(
      http.post("/api/v1/spaces/{spaceId}/snapshots", async ({ request, response }) => {
        const { name } = await request.json();
        sent.push(name);
        return response(201).json({ ...manual, id: `snapshot:new-${sent.length}`, name, createdAt: hoursAgo(0) });
      }),
    );
    const user = userEvent.setup();
    render(<BackupCenter userId={owner} isAdmin />);
    const personalCard = await screen.findByRole("region", { name: "个人空间" });
    await user.click(within(personalCard).getByRole("button", { name: "立即创建快照" }));
    const offered = (await screen.findByRole("textbox", { name: "快照名称" })) as HTMLInputElement;
    expect(offered.value).toBe("手动快照 2026-10-12 12:00");
    // A keystroke taken back leaves the name as offered. The dialog stays
    // open past the minute: the snapshot is named when it is taken.
    await user.type(offered, "x{Backspace}");
    vi.setSystemTime(new Date(2026, 9, 12, 12, 1, 30));
    await user.click(screen.getByRole("button", { name: "创建快照" }));
    await waitFor(() => expect(sent).toEqual(["手动快照 2026-10-12 12:01"]));

    // A name of one's own is kept as typed.
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "快照名称" })).toBeNull());
    await user.click(within(personalCard).getByRole("button", { name: "立即创建快照" }));
    const field = await screen.findByRole("textbox", { name: "快照名称" });
    await user.clear(field);
    await user.type(field, "整理照片前");
    await user.click(screen.getByRole("button", { name: "创建快照" }));
    await waitFor(() => expect(sent).toEqual(["手动快照 2026-10-12 12:01", "整理照片前"]));
  });

  it("does not resend an uncertain manual snapshot when its offered name would change", async () => {
    const snapshots: Snapshot[] = [];
    const writes: { spaceId: string; name: string }[] = [];
    const reads: string[] = [];
    serve({ snapshots });
    server.use(
      http.post("/api/v1/spaces/{spaceId}/snapshots", async ({ params, request, response }) => {
        const { name } = await request.json();
        writes.push({ name, spaceId: params.spaceId });
        const saved = { ...manual, id: `snapshot:created-${writes.length}`, name, spaceId: params.spaceId };
        snapshots.push(saved);
        return writes.length === 1 ? HttpResponse.error() : response(201).json(saved);
      }),
      http.get("/api/v1/spaces/{spaceId}/snapshots", ({ params, response }) => {
        reads.push(params.spaceId);
        return response(200).json({ items: snapshots.filter((item) => item.spaceId === params.spaceId) });
      }),
    );
    const user = userEvent.setup();
    render(<BackupCenter userId={owner} isAdmin />);
    const card = await screen.findByRole("region", { name: "个人空间" });
    const open = () => user.click(within(card).getByRole("button", { name: "立即创建快照" }));
    await open();
    let dialog = screen.getByRole("dialog", { name: "创建快照" });
    await user.click(within(dialog).getByRole("button", { name: "创建快照" }));
    const original = "手动快照 2026-10-12 12:00";
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(original);
    expect(within(dialog).getByRole("button", { name: "核对快照" })).toHaveFocus();
    expect(writes).toEqual([{ name: original, spaceId: personal.id }]);
    vi.setSystemTime(new Date(2026, 9, 12, 12, 2));

    await user.click(within(dialog).getByRole("button", { name: "稍后核对" }));
    await user.click(
      within(screen.getByRole("region", { name: "共享空间" })).getByRole("button", { name: "立即创建快照" }),
    );
    const other = screen.getByRole("dialog", { name: "创建快照" });
    expect(within(other).getByRole("button", { name: "创建快照" })).toBeEnabled();
    await user.click(within(other).getByRole("button", { name: "取消" }));
    await open();
    dialog = screen.getByRole("dialog", { name: "创建快照" });
    const name = within(dialog).getByRole("textbox", { name: "快照名称" });
    expect(name).toHaveValue(original);
    expect(name).toHaveAttribute("readonly");
    // Enter or a submit event still cannot replay a write in the recovery state.
    fireEvent.submit(name.closest("form")!);
    const readsBefore = reads.length;
    await user.click(within(dialog).getByRole("button", { name: "核对快照" }));
    expect(await within(dialog).findByText(/列表中已有同名快照/)).toBeVisible();
    expect(reads.slice(readsBefore)).toEqual([personal.id]);
    expect(writes).toHaveLength(1);
    expect(screen.queryByText(/已创建快照/)).toBeNull();

    within(dialog).getByRole("button", { name: "另建一份快照" }).focus();
    await user.keyboard("{Enter}");
    expect(name).toHaveFocus();
    expect(writes).toHaveLength(1);
    expect(name).toHaveValue("手动快照 2026-10-12 12:02");
    await user.click(within(dialog).getByRole("button", { name: "创建快照" }));
    expect(await screen.findByText("已创建快照“手动快照 2026-10-12 12:02”")).toBeVisible();
    expect(writes).toEqual([
      { name: original, spaceId: personal.id },
      { name: "手动快照 2026-10-12 12:02", spaceId: personal.id },
    ]);
  });

  it("keeps a manual snapshot outcome uncertain when a read fails or the observed name is absent", async () => {
    const writes: string[] = [];
    let read = 0;
    serve();
    server.use(
      http.post("/api/v1/spaces/{spaceId}/snapshots", async ({ request }) => {
        writes.push((await request.json()).name);
        return HttpResponse.error();
      }),
      http.get("/api/v1/spaces/{spaceId}/snapshots", ({ params, response }) => {
        if (params.spaceId === personal.id) {
          read++;
          if (read === 2) return HttpResponse.error();
          if (read === 3) return response(200).json({ items: [familyShot] });
          if (read === 4)
            return new Response(JSON.stringify({ items: [{ ...manual, sizeBytes: "broken" }] }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
        }
        return response(200).json({ items: params.spaceId === personal.id ? [manual] : [familyShot] });
      }),
    );
    const user = userEvent.setup();
    render(<BackupCenter userId={owner} isAdmin />);
    const card = await screen.findByRole("region", { name: "个人空间" });
    await within(card).findByText("定时 · 每天 03:00");
    await user.click(within(card).getByRole("button", { name: "立即创建快照" }));
    const dialog = screen.getByRole("dialog", { name: "创建快照" });
    await user.click(within(dialog).getByRole("button", { name: "创建快照" }));
    const check = await within(dialog).findByRole("button", { name: "核对快照" });
    await user.click(check);
    expect(await within(dialog).findByText(/未能读取快照列表/)).toBeVisible();
    expect(within(dialog).queryByRole("button", { name: "另建一份快照" })).toBeNull();
    await user.click(check);
    expect(await within(dialog).findByText(/未能读取快照列表/)).toBeVisible();
    expect(within(dialog).queryByRole("button", { name: "另建一份快照" })).toBeNull();
    await user.click(check);
    expect(await within(dialog).findByText(/未能读取快照列表/)).toBeVisible();
    expect(within(dialog).queryByRole("button", { name: "另建一份快照" })).toBeNull();
    await user.click(check);
    expect(await within(dialog).findByText(/列表中未列出同名快照/)).toBeVisible();
    expect(within(dialog).getByText(/仍无法确认/)).toBeVisible();
    await user.click(within(dialog).getByRole("button", { name: "另建一份快照" }));
    const name = within(dialog).getByRole("textbox", { name: "快照名称" });
    expect(name).toHaveValue("");
    await user.type(name, writes[0]);
    await user.click(within(dialog).getByRole("button", { name: "创建快照" }));
    expect(await within(dialog).findByText("请为新的快照使用不同的名称。")).toBeVisible();
    expect(writes).toHaveLength(1);
    expect(read).toBe(5);
    expect(screen.queryByText(/已创建快照/)).toBeNull();
    await user.click(within(dialog).getByRole("button", { name: "取消" }));
    await user.click(within(card).getByRole("button", { name: "立即创建快照" }));
    const reopened = screen.getByRole("dialog", { name: "创建快照" });
    expect(within(reopened).getByRole("alert")).toHaveTextContent(writes[0]);
    expect(within(reopened).getByRole("button", { name: "核对快照" })).toBeEnabled();
  });

  it.each(["wrong-space", "wrong-name", "empty-id", "malformed-date", "malformed-size", "unexpected-status"] as const)(
    "does not claim snapshot creation success for a %s response",
    async (kind) => {
      serve();
      server.use(
        http.post("/api/v1/spaces/{spaceId}/snapshots", async ({ request, response }) => {
          const { name } = await request.json();
          const payload = {
            ...manual,
            spaceId: kind === "wrong-space" ? shared.id : personal.id,
            name: kind === "wrong-name" ? "另一份" : name,
            id: kind === "empty-id" ? "" : "snapshot:new",
            createdAt: kind === "malformed-date" ? "not-a-date" : manual.createdAt,
          };
          if (kind === "malformed-size")
            return new Response(JSON.stringify({ ...payload, sizeBytes: "broken" }), {
              status: 201,
              headers: { "content-type": "application/json" },
            });
          return kind === "unexpected-status"
            ? HttpResponse.json(payload, { status: 200 })
            : response(201).json(payload);
        }),
      );
      const user = userEvent.setup();
      render(<BackupCenter userId={owner} isAdmin />);
      const card = await screen.findByRole("region", { name: "个人空间" });
      await user.click(within(card).getByRole("button", { name: "立即创建快照" }));
      const dialog = screen.getByRole("dialog", { name: "创建快照" });
      await user.click(within(dialog).getByRole("button", { name: "创建快照" }));
      expect(await within(dialog).findByRole("button", { name: "核对快照" })).toBeEnabled();
      expect(screen.queryByText(/已创建快照/)).toBeNull();
    },
  );

  it("does not replace a pending snapshot dialog when a background create button is activated", async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const writes: string[] = [];
    serve();
    server.use(
      http.post("/api/v1/spaces/{spaceId}/snapshots", async ({ params }) => {
        writes.push(params.spaceId);
        await pending;
        return HttpResponse.error();
      }),
    );
    const user = userEvent.setup();
    try {
      render(<BackupCenter userId={owner} isAdmin />);
      const card = await screen.findByRole("region", { name: "个人空间" });
      await user.click(within(card).getByRole("button", { name: "立即创建快照" }));
      const dialog = screen.getByRole("dialog", { name: "创建快照" });
      await user.click(within(dialog).getByRole("button", { name: "创建快照" }));
      await waitFor(() => expect(writes).toEqual([personal.id]));
      // The modal should own dispatch even if a background button is activated by keyboard.
      fireEvent.click(
        within(screen.getByRole("region", { name: "共享空间" })).getByRole("button", { name: "立即创建快照" }),
      );
      expect(screen.getByRole("dialog", { name: "创建快照" })).toBe(dialog);
      expect(within(dialog).getByText("个人空间")).toBeVisible();
      release();
      expect(await within(dialog).findByRole("alert")).toHaveTextContent("手动快照 2026-10-12 12:00");
      expect(writes).toEqual([personal.id]);
    } finally {
      release();
    }
  });

  it("does not let a retired snapshot dialog close or refresh the next user's dialog", async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    serve();
    server.use(
      http.post("/api/v1/spaces/{spaceId}/snapshots", async ({ request, response }) => {
        const { name } = await request.json();
        await pending;
        return response(201).json({ ...manual, id: "snapshot:late", name });
      }),
    );
    const create = vi.spyOn(backupAPI, "createSnapshot");
    const reads = vi.spyOn(backupAPI, "listSnapshots");
    try {
      const user = userEvent.setup();
      const view = render(<BackupCenter userId={owner} isAdmin />);
      const personalCard = await screen.findByRole("region", { name: "个人空间" });
      await user.click(within(personalCard).getByRole("button", { name: "立即创建快照" }));
      await user.click(
        within(screen.getByRole("dialog", { name: "创建快照" })).getByRole("button", { name: "创建快照" }),
      );
      expect(create).toHaveBeenCalledOnce();

      view.rerender(<BackupCenter userId="user:next" isAdmin />);
      const sharedCard = await screen.findByRole("region", { name: "共享空间" });
      await user.click(within(sharedCard).getByRole("button", { name: "立即创建快照" }));
      const dialog = screen.getByRole("dialog", { name: "创建快照" });
      expect(within(dialog).getByText("共享空间")).toBeVisible();
      await waitFor(() => expect(reads.mock.calls.length).toBeGreaterThanOrEqual(4));
      const readsBefore = reads.mock.calls.length;
      await act(async () => {
        release();
        await create.mock.results[0].value;
      });
      expect(dialog).toBeInTheDocument();
      expect(screen.queryByText(/已创建快照/)).toBeNull();
      expect(reads.mock.calls.length).toBe(readsBefore);
    } finally {
      release();
      create.mockRestore();
      reads.mockRestore();
    }
  });

  it("allows correcting a snapshot name after a definite name conflict", async () => {
    const names: string[] = [];
    serve();
    server.use(
      http.post("/api/v1/spaces/{spaceId}/snapshots", async ({ request, response }) => {
        const { name } = await request.json();
        names.push(name);
        return names.length === 1
          ? HttpResponse.json(apiError("name_conflict"), { status: 409 })
          : response(201).json({ ...manual, id: "snapshot:corrected", name });
      }),
    );
    const user = userEvent.setup();
    render(<BackupCenter userId={owner} isAdmin />);
    const card = await screen.findByRole("region", { name: "个人空间" });
    await user.click(within(card).getByRole("button", { name: "立即创建快照" }));
    const dialog = screen.getByRole("dialog", { name: "创建快照" });
    const create = within(dialog).getByRole("button", { name: "创建快照" });
    await user.click(create);
    expect(await within(dialog).findByText("这个空间已有同名快照")).toBeVisible();
    expect(within(dialog).queryByRole("button", { name: "核对快照" })).toBeNull();
    const field = within(dialog).getByRole("textbox", { name: "快照名称" });
    await user.clear(field);
    await user.type(field, "另一个有效名称");
    await user.click(create);
    expect(await screen.findByText("已创建快照“另一个有效名称”")).toBeVisible();
    expect(names).toEqual(["手动快照 2026-10-12 12:00", "另一个有效名称"]);
  });

  it("says nothing about protection until every space has answered", async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    serve();
    server.use(
      // Holds back the shared space's schedule; answering nothing, it then
      // passes the request on to serve's handler.
      http.get("/api/v1/spaces/{spaceId}/snapshot-schedule", async ({ params }) => {
        if (params.spaceId === shared.id) await pending;
      }),
    );
    render(<BackupCenter userId={owner} isAdmin />);
    const hero = await screen.findByRole("region", { name: "保护状态" });
    await waitFor(() => expect(within(hero).getByText("正在检查…")).toBeTruthy());
    expect(hero.getAttribute("aria-busy")).toBe("true");
    expect(within(hero).queryByRole("heading")).toBeNull();
    release();
    expect(await within(hero).findByRole("heading", { name: "共享空间还没有开启定时快照" })).toBeTruthy();
  });

  it.each(["retry", "choose", "missing"] as const)(
    "distinguishes an unreadable original folder from a missing one (%s)",
    async (action) => {
      const { sent, handlers } = restores(({ body }) => ({
        id: "file:restored",
        spaceId: personal.id,
        ...(body.parentId && { parentId: body.parentId }),
        name: body.name,
        kind: "file",
        sizeBytes: plan.sizeBytes,
        modifiedAt: hoursAgo(0),
      }));
      const nested = { ...folder, id: "entry:archive", parentId: folder.id, name: "归档" };
      const liveNested = { ...liveDocs, id: "file:archive", parentId: liveDocs.id, name: nested.name };
      const storedPlan = action === "retry" ? { ...plan, parentId: nested.id } : plan;
      serve({ entries: [liveDocs, liveNested], snapshotEntries: [folder, nested, storedPlan] });
      let unavailable = action !== "missing";
      server.use(
        ...handlers,
        http.get("/api/v1/spaces/{spaceId}/entries", ({ params, query, response }) => {
          const parent = query.get("parentId") ?? "";
          if (params.spaceId !== personal.id || parent !== (action === "retry" ? liveDocs.id : "")) return;
          if (unavailable) return response(423).json(apiError("volume_unavailable", "File list unavailable"));
          if (action === "missing") return response(200).json({ items: [] });
        }),
      );
      const user = userEvent.setup();
      render(<BackupCenter userId={owner} isAdmin />);
      await user.click(
        within(await screen.findByRole("navigation", { name: "备份中心导航" })).getByRole("button", { name: "快照" }),
      );
      const browser = await screen.findByRole("region", { name: `快照 ${nightly.name}` });
      await user.click(await within(browser).findByRole("button", { name: "文档" }));
      if (action === "retry") await user.click(await within(browser).findByRole("button", { name: "归档" }));
      await user.click(await within(browser).findByRole("button", { name: "恢复 计划.docx" }));

      const dialog = within(await screen.findByRole("dialog", { name: "恢复文件" }));
      const submit = dialog.getByRole("button", { name: "恢复" });
      if (action === "missing") {
        expect(await dialog.findByText(/原文件夹“文档”已不在空间中/)).toBeTruthy();
      } else {
        await dialog.findByRole("alert");
        expect(submit).toBeDisabled();
        expect(dialog.queryByText("原位置")).toBeNull();
        await user.click(submit);
        expect(sent).toEqual([]);
        unavailable = false;
        if (action === "retry") {
          await user.click(dialog.getByRole("button", { name: "重试查找" }));
          expect(await dialog.findByText("原位置")).toBeTruthy();
          expect(dialog.getByText("个人空间 / 文档 / 归档")).toBeTruthy();
        } else {
          await user.click(dialog.getByRole("button", { name: "选择位置" }));
          const picker = dialog.getByRole("group", { name: "选择恢复位置" });
          expect(submit).toBeDisabled();
          await user.click(within(picker).getByRole("button", { name: "恢复到这里" }));
          expect(dialog.queryByRole("alert")).toBeNull();
        }
      }
      // The original location appears before its name-conflict check finishes.
      await waitFor(() => expect(submit).toBeEnabled());
      await user.click(submit);
      await waitFor(() =>
        expect(sent).toEqual([
          {
            snapshotId: nightly.id,
            entryId: plan.id,
            body: { parentId: action === "retry" ? liveNested.id : "", name: plan.name },
          },
        ]),
      );
    },
  );

  it("restores a file to its original folder and offers another name when it is taken", async () => {
    const sent: Restore[] = [];
    serve();
    server.use(
      http.post("/api/v1/snapshots/{snapshotId}/entries/{entryId}/restore", async ({ params, request, response }) => {
        const body = await request.json();
        sent.push({ snapshotId: params.snapshotId, entryId: params.entryId, body });
        // The original folder has a file of that name by the time of the first try.
        if (sent.length === 1)
          return response(409).json(apiError("name_conflict", "a file with this name already exists"));
        return response(201).json({
          id: "file:restored",
          spaceId: personal.id,
          parentId: liveDocs.id,
          name: body.name,
          kind: "file",
          sizeBytes: 2048,
          modifiedAt: hoursAgo(0),
        });
      }),
    );
    const user = userEvent.setup();
    render(<BackupCenter userId={owner} isAdmin />);
    await user.click(
      within(await screen.findByRole("navigation", { name: "备份中心导航" })).getByRole("button", { name: "快照" }),
    );
    const browser = await screen.findByRole("region", { name: `快照 ${nightly.name}` });
    await user.click(await within(browser).findByRole("button", { name: "文档" }));
    await user.click(await within(browser).findByRole("button", { name: "恢复 计划.docx" }));

    const dialog = await screen.findByRole("dialog", { name: "恢复文件" });
    await waitFor(() => expect(within(dialog).getByText("个人空间 / 文档")).toBeTruthy());
    expect(within(dialog).getByText("原位置")).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "恢复" }));
    expect((await within(dialog).findByRole("alert")).textContent).toContain("已有名为“计划.docx”的项目");
    await user.click(within(dialog).getByRole("button", { name: /^改用/ }));
    const name = within(dialog).getByRole("textbox", { name: "恢复后的名称" }) as HTMLInputElement;
    expect(name.value).toMatch(/^计划 \(恢复 \d\d-\d\d \d\d\.\d\d\)\.docx$/);
    await user.click(within(dialog).getByRole("button", { name: "恢复" }));

    expect(await screen.findByText(/已恢复“计划 \(恢复/)).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "恢复文件" })).toBeNull();
    expect(sent).toEqual([
      { snapshotId: nightly.id, entryId: plan.id, body: { parentId: liveDocs.id, name: "计划.docx" } },
      { snapshotId: nightly.id, entryId: plan.id, body: { parentId: liveDocs.id, name: name.value } },
    ]);
  });

  it("saves a schedule only when asked, and keeps the shared one read-only for members", async () => {
    const saved = serveSchedules([schedule(personal), schedule(shared, { canManage: false })]);
    const user = userEvent.setup();
    render(<BackupCenter userId={owner} isAdmin={false} />);
    await user.click(
      within(await screen.findByRole("navigation", { name: "备份中心导航" })).getByRole("button", { name: "定时快照" }),
    );

    const personalCard = await screen.findByRole("region", { name: "个人空间的定时快照" });
    await user.click(within(personalCard).getByRole("switch", { name: "开启个人空间的定时快照" }));
    // A new schedule starts on the default plan; the editor is behind 自定义.
    expect(within(personalCard).getByRole("radio", { name: /^标准/ }).getAttribute("aria-checked")).toBe("true");
    expect(within(personalCard).queryByRole("radio", { name: "每周" })).toBeNull();
    await user.click(within(personalCard).getByRole("radio", { name: /^自定义/ }));
    await user.click(within(personalCard).getByRole("radio", { name: "每周" }));
    expect((within(personalCard).getByRole("spinbutton", { name: "保留份数" }) as HTMLInputElement).value).toBe("8");
    await user.click(within(personalCard).getByRole("radio", { name: "周五" }));
    expect(saved).toEqual([]);
    await user.click(within(personalCard).getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(saved).toEqual([
        {
          enabled: true,
          frequency: "weekly",
          time: "03:00",
          weekday: 5,
          keep: 8,
          retention: "count",
          tiers: { hourly: 0, daily: 0, weekly: 0, monthly: 0 },
        },
      ]),
    );
    expect(await screen.findByText("个人空间将每周五 03:00拍摄快照")).toBeTruthy();

    const sharedCard = screen.getByRole("region", { name: "共享空间的定时快照" });
    expect((within(sharedCard).getByRole("switch") as HTMLButtonElement).disabled).toBe(true);
    expect(within(sharedCard).getByText(/管理员尚未为共享空间开启定时快照/)).toBeTruthy();
  });

  it.each([
    { outcome: "saved enable, earlier value", enabled: true, readFailed: false, saveFailed: false },
    { outcome: "saved disable, earlier read error", enabled: false, readFailed: true, saveFailed: false },
    { outcome: "refused disable, earlier valid value", enabled: false, readFailed: false, saveFailed: true },
  ])(
    "keeps the authoritative schedule and accepts the other reads: $outcome",
    async ({ enabled, readFailed, saveFailed }) => {
      const initial = schedule(personal, { enabled: !enabled });
      const earlier = saveFailed ? { ...initial, time: "04:00" } : initial;
      const later = schedule(personal, { enabled: !enabled, time: "07:00" });
      const earlierSnapshot = { ...manual, id: "snapshot:earlier-list", name: "之前刷新返回的新快照条目" };
      const laterSnapshot = { ...manual, id: "snapshot:later-list", name: "保存后刷新返回的快照条目" };
      let phase: "initial" | "earlier" | "later" = "initial";
      let release!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      const earlierScheduleReads: string[] = [];
      const earlierSnapshotReads: string[] = [];
      const writes: Array<[string, boolean]> = [];
      serve({ schedules: [initial, schedule(shared)] });
      server.use(
        http.get("/api/v1/spaces/{spaceId}/snapshot-schedule", async ({ params, response }) => {
          if (phase === "initial") return;
          if (phase === "later") return response(200).json(later);
          earlierScheduleReads.push(params.spaceId);
          if (params.spaceId === shared.id) {
            return response(200).json(schedule(shared, { enabled: true, time: "06:00" }));
          }
          if (readFailed) {
            await pending;
            return response.untyped(Response.json(apiError("request_failed"), { status: 503 }));
          }
          return response(200).json(earlier);
        }),
        http.get("/api/v1/spaces/{spaceId}/snapshots", async ({ params, response }) => {
          if (phase === "initial") return;
          if (phase === "later") return response(200).json({ items: [laterSnapshot] });
          earlierSnapshotReads.push(params.spaceId);
          // A quick schedule read may still wait for its paired snapshot list.
          await pending;
          return response(200).json({ items: [params.spaceId === personal.id ? earlierSnapshot : familyShot] });
        }),
        http.put("/api/v1/spaces/{spaceId}/snapshot-schedule", async ({ params, request, response }) => {
          const settings = await request.json();
          writes.push([params.spaceId, settings.enabled]);
          if (saveFailed) return response.untyped(Response.json(apiError("invalid_schedule"), { status: 422 }));
          return response(200).json({ ...initial, ...settings, tiers: settings.tiers ?? initial.tiers });
        }),
      );
      const user = userEvent.setup();
      render(<BackupCenter userId={owner} isAdmin />);
      try {
        const initialSharedCard = await screen.findByRole("region", { name: "共享空间" });
        expect(await within(initialSharedCard).findByText("未开启定时快照")).toBeVisible();
        const nav = await screen.findByRole("navigation", { name: "备份中心导航" });
        const navigate = (page: string) => user.click(within(nav).getByRole("button", { name: page }));
        await navigate("快照");
        const pickSpace = (name: string) => user.click(screen.getByRole("radio", { name }));
        const refresh = () => user.click(screen.getByRole("button", { name: "刷新快照" }));
        const list = () => screen.getByRole("listbox", { name: "快照列表" });
        await within(list()).findByText(manual.name);

        phase = "earlier";
        await refresh();
        await pickSpace("共享空间");
        await refresh();
        await waitFor(() => {
          expect(earlierScheduleReads).toEqual([personal.id, shared.id]);
          expect(earlierSnapshotReads).toEqual([personal.id, shared.id]);
        });

        await navigate("定时快照");
        const card = await screen.findByRole("region", { name: "个人空间的定时快照" });
        const toggle = within(card).getByRole("switch");
        expect(toggle).toHaveAttribute("aria-checked", String(!enabled));
        await user.click(toggle);
        await user.click(within(card).getByRole("button", { name: "保存" }));
        const successMessage = enabled ? "个人空间将每天 03:00拍摄快照" : "已关闭个人空间的定时快照";
        await waitFor(() => expect(writes).toEqual([[personal.id, enabled]]));
        if (saveFailed) {
          await waitFor(() => expect(within(card).getByRole("button", { name: "保存" })).toBeEnabled());
          expect(screen.queryByText(successMessage)).toBeNull();
        } else {
          expect(await screen.findByText(successMessage)).toBeVisible();
        }

        await navigate("快照");
        await pickSpace("个人空间");
        await act(async () => release());
        expect(await within(list()).findByText(earlierSnapshot.name)).toBeVisible();
        await navigate("概览");
        const personalCard = await screen.findByRole("region", { name: "个人空间" });
        const sharedCard = await screen.findByRole("region", { name: "共享空间" });
        expect(await within(sharedCard).findByText("定时 · 每天 06:00")).toBeVisible();
        expect(within(personalCard).queryByText(/无法读取定时快照设置/)).toBeNull();
        expect(
          within(personalCard).getByText(
            saveFailed ? "定时 · 每天 04:00" : enabled ? "定时 · 每天 03:00" : "未开启定时快照",
          ),
        ).toBeVisible();

        phase = "later";
        await navigate("快照");
        await refresh();
        expect(await within(list()).findByText(laterSnapshot.name)).toBeVisible();
        await navigate("定时快照");
        expect(
          within(await screen.findByRole("region", { name: "个人空间的定时快照" })).getByRole("switch"),
        ).toHaveAttribute("aria-checked", String(!enabled));
        expect(writes).toEqual([[personal.id, enabled]]);
      } finally {
        release();
      }
    },
  );

  it.each([
    { name: "older healthy read", earlierFails: false, laterFails: false, earlierFirst: false },
    { name: "older offline read", earlierFails: true, laterFails: false, earlierFirst: false },
    { name: "newer unconfirmed schedule", earlierFails: false, laterFails: true, earlierFirst: false },
    { name: "newer pending read", earlierFails: false, laterFails: false, earlierFirst: true },
  ])("keeps the newest applied protection state: $name", async ({ earlierFails, laterFails, earlierFirst }) => {
    const api = await import("./api");
    const snapshots = vi.spyOn(api, "listSnapshots");
    const schedules = vi.spyOn(api, "getSchedule");
    let snapshotsRead = 0;
    let schedulesRead = 0;
    const release: (() => void)[] = [];
    const pending = [0, 1].map(
      (read) =>
        new Promise<void>((resolve) => {
          release[read] = resolve;
        }),
    );
    const earlier = { ...manual, id: "snapshot:earlier", name: "较早刷新返回的快照" };
    const later = { ...manual, id: "snapshot:later", name: "较新刷新返回的快照" };
    serve();
    server.use(
      http.get("/api/v1/spaces/{spaceId}/snapshots", async ({ params, response }) => {
        if (params.spaceId !== personal.id) return;
        const read = snapshotsRead++ - 1;
        if (read < 0) return;
        await pending[read];
        if (read === 0 && earlierFails)
          return response.untyped(Response.json(apiError("volume_unavailable"), { status: 423 }));
        return response(200).json({ items: [read === 0 ? earlier : later] });
      }),
      http.get("/api/v1/spaces/{spaceId}/snapshot-schedule", async ({ params, response }) => {
        if (params.spaceId !== personal.id) return;
        const read = schedulesRead++ - 1;
        if (read < 0) return;
        await pending[read];
        if (read === 0 ? earlierFails : laterFails) {
          return response.untyped(Response.json(apiError("request_failed"), { status: 503 }));
        }
        return response(200).json(schedule(personal, { enabled: true, time: read === 0 ? "04:00" : "06:00" }));
      }),
    );
    const user = userEvent.setup();
    render(<BackupCenter userId={owner} isAdmin />);
    const nav = screen.getByRole("navigation", { name: "备份中心导航" });
    const overviewCard = () => screen.getByRole("region", { name: "个人空间" });
    const goTo = (page: string) => user.click(within(nav).getByRole("button", { name: page }));
    const list = () => screen.getByRole("listbox", { name: "快照列表" });
    const settle = (read: number) =>
      act(async () => {
        release[read]();
        // Observe the real API calls, not just the release of MSW's bodies,
        // so late reads cannot pass a negative assertion by still waiting.
        const snapshotIndex = snapshots.mock.calls.findLastIndex(([id]) => id === personal.id) - (1 - read);
        const scheduleIndex = schedules.mock.calls.findLastIndex(([id]) => id === personal.id) - (1 - read);
        await Promise.allSettled([
          snapshots.mock.results[snapshotIndex].value,
          schedules.mock.results[scheduleIndex].value,
        ]);
      });

    try {
      await waitFor(() => expect(within(overviewCard()).getByText("定时 · 每天 03:00")).toBeVisible());
      await goTo("快照");
      const refresh = screen.getByRole("button", { name: "刷新快照" });
      await user.click(refresh);
      await waitFor(() => expect([snapshotsRead, schedulesRead]).toEqual([2, 2]));
      await user.click(refresh);
      await waitFor(() => expect([snapshotsRead, schedulesRead]).toEqual([3, 3]));

      if (earlierFirst) {
        await settle(0);
        expect(await within(list()).findByText(earlier.name)).toBeVisible();
      }
      await settle(1);
      expect(await within(list()).findByText(later.name)).toBeVisible();
      if (!earlierFirst) await settle(0);
      expect(within(list()).getByText(later.name)).toBeVisible();
      expect(within(list()).queryByText(earlier.name)).toBeNull();

      await goTo("概览");
      if (laterFails) {
        expect(within(overviewCard()).getByText(/无法读取定时快照设置/)).toBeVisible();
      } else {
        expect(within(overviewCard()).getByText("定时 · 每天 06:00")).toBeVisible();
        expect(within(overviewCard()).queryByText(/无法读取定时快照设置|数据卷离线/)).toBeNull();
      }
    } finally {
      release.forEach((end) => end());
      snapshots.mockRestore();
      schedules.mockRestore();
    }
  });

  it("reaches far back with tiered retention, keeping fewer snapshots the older they are", async () => {
    const saved = serveSchedules([schedule(personal, { enabled: true }), schedule(shared)]);
    const user = userEvent.setup();
    render(<BackupCenter userId={owner} isAdmin />);
    await user.click(
      within(await screen.findByRole("navigation", { name: "备份中心导航" })).getByRole("button", { name: "定时快照" }),
    );

    const card = await screen.findByRole("region", { name: "个人空间的定时快照" });
    expect(within(card).getByRole("img").getAttribute("aria-label")).toBe("保留 14 份定时快照，最早约 14 天前");
    // 长期 is tiered retention under its plain name, with nothing to tune.
    await user.click(within(card).getByRole("radio", { name: /^长期/ }));
    expect(within(card).queryByRole("spinbutton")).toBeNull();
    expect(within(card).getByRole("img").getAttribute("aria-label")).toBe("保留约 31 份定时快照，最早约 1 年前");
    await user.click(within(card).getByRole("radio", { name: /^自定义/ }));
    expect(within(card).getByRole("radio", { name: "智能保留" }).getAttribute("aria-checked")).toBe("true");
    const value = (name: string) => (within(card).getByRole("spinbutton", { name }) as HTMLInputElement).value;
    expect([value("保留最近几天"), value("保留最近几周"), value("保留最近几个月")]).toEqual(["14", "8", "12"]);
    expect(within(card).queryByRole("spinbutton", { name: "保留最近几小时" })).toBeNull();

    // Hourly snapshots add a day of hours to the suggested tiers.
    await user.click(within(card).getByRole("radio", { name: "每小时" }));
    expect(value("保留最近几小时")).toBe("24");
    await user.click(within(card).getByRole("button", { name: "保留最近几周减一" }));
    expect(within(card).getByText("越近越密，最远可回到约 12 个月前，最多 57 份")).toBeTruthy();
    await user.click(within(card).getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(saved).toEqual([
        {
          enabled: true,
          frequency: "hourly",
          time: "03:00",
          weekday: 0,
          keep: 24,
          retention: "tiered",
          tiers: { hourly: 24, daily: 14, weekly: 7, monthly: 12 },
        },
      ]),
    );

    // Seven weeks reach farther back than one month.
    fireEvent.change(within(card).getByRole("spinbutton", { name: "保留最近几个月" }), { target: { value: "1" } });
    expect(within(card).getByText("越近越密，最远可回到约 7 周前，最多 46 份")).toBeTruthy();
  });

  it("saves a plan as its schedule and puts back what was saved", async () => {
    const saved = serveSchedules([schedule(personal, { enabled: true, time: "02:30" }), schedule(shared)]);
    const user = userEvent.setup();
    render(<BackupCenter userId={owner} isAdmin />);
    await user.click(
      within(await screen.findByRole("navigation", { name: "备份中心导航" })).getByRole("button", { name: "定时快照" }),
    );
    const card = await screen.findByRole("region", { name: "个人空间的定时快照" });

    await user.click(within(card).getByRole("radio", { name: /^频繁/ }));
    expect(within(card).getByRole("combobox", { name: "分钟" })).toBeTruthy();
    expect(within(card).queryByRole("combobox", { name: "小时" })).toBeNull();
    await user.click(within(card).getByRole("button", { name: "还原" }));
    expect(within(card).getByRole("radio", { name: /^标准/ }).getAttribute("aria-checked")).toBe("true");
    expect(within(card).queryByRole("button", { name: "保存" })).toBeNull();

    await user.click(within(card).getByRole("radio", { name: /^频繁/ }));
    await user.click(within(card).getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(saved).toEqual([
        {
          enabled: true,
          frequency: "hourly",
          time: "02:30",
          weekday: 0,
          keep: 24,
          retention: "tiered",
          tiers: { hourly: 24, daily: 14, weekly: 8, monthly: 12 },
        },
      ]),
    );
  });

  it("cancels a pending snapshot-folder read when leaving Snapshots", async () => {
    let release = () => {};
    const pending = new Promise<void>((resolve) => (release = resolve));
    let requestSignal: AbortSignal | undefined;
    serve();
    server.use(
      http.get("/api/v1/snapshots/{snapshotId}/entries", async ({ params, request, response }) => {
        if (params.snapshotId !== nightly.id) return;
        requestSignal = request.signal;
        await pending;
        return response(200).json({ items: [] });
      }),
    );
    const user = userEvent.setup();
    render(<BackupCenter userId={owner} isAdmin />);
    const nav = within(await screen.findByRole("navigation", { name: "备份中心导航" }));
    try {
      await user.click(nav.getByRole("button", { name: "快照" }));
      await waitFor(() => expect(requestSignal).toBeDefined());
      expect(requestSignal?.aborted).toBe(false);
      await user.click(nav.getByRole("button", { name: "概览" }));
      await waitFor(() => expect(requestSignal?.aborted).toBe(true));
    } finally {
      release();
    }
  });

  it("shows a snapshot folder whose read was under way when the window was minimized", async () => {
    let release = () => {};
    const pending = new Promise<void>((resolve) => (release = resolve));
    const asked = vi.fn();
    serve();
    server.use(
      http.get("/api/v1/snapshots/{snapshotId}/entries", async ({ params }) => {
        if (params.snapshotId !== nightly.id) return;
        asked();
        await pending;
      }),
    );
    const user = userEvent.setup();
    const { container } = render(
      <div data-window-id="backup">
        <BackupCenter userId={owner} isAdmin />
      </div>,
    );
    const frame = container.firstElementChild!;
    const nav = within(await screen.findByRole("navigation", { name: "备份中心导航" }));
    try {
      await user.click(nav.getByRole("button", { name: "快照" }));
      await waitFor(() => expect(asked).toHaveBeenCalledOnce());
      await act(async () => frame.setAttribute("hidden", ""));
      await act(async () => frame.removeAttribute("hidden"));
    } finally {
      release();
    }
    expect(await screen.findByText("文档")).toBeInTheDocument();
    expect(asked).toHaveBeenCalledOnce();
  });

  it.each(["success", "leave", "keyboard"] as const)(
    "retries the same snapshot folder after a temporary read failure (%s)",
    async (mode) => {
      serve();
      const reads: string[] = [];
      let retrySignal: AbortSignal | undefined;
      let release = () => {};
      const hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      server.use(
        http.get("/api/v1/snapshots/{snapshotId}/entries", async ({ params, query, request, response }) => {
          const parentId = query.get("parentId") ?? "";
          expect(params.snapshotId).toBe(nightly.id);
          reads.push(parentId);
          if (!parentId) return response(200).json({ items: [folder] });
          if (reads.length === 2)
            return response.untyped(Response.json(apiError("volume_unavailable"), { status: 503 }));
          if (mode !== "success") {
            retrySignal = request.signal;
            await hold;
          }
          return response(200).json({ items: [plan] });
        }),
      );
      const user = userEvent.setup();
      render(<BackupCenter userId={owner} isAdmin />);
      await user.click(
        within(await screen.findByRole("navigation", { name: "备份中心导航" })).getByRole("button", { name: "快照" }),
      );
      const browser = await screen.findByRole("region", { name: `快照 ${nightly.name}` });
      await user.click(await within(browser).findByRole("button", { name: folder.name }));
      await within(browser).findByRole("alert");
      expect(reads).toEqual(["", folder.id]);
      try {
        const retry = within(browser).getByRole("button", { name: "重试读取" });
        if (mode === "keyboard") {
          retry.focus();
          expect(retry).toHaveFocus();
          await user.keyboard("{Enter}");
          await waitFor(() => expect(retrySignal).toBeDefined());
          expect(reads).toEqual(["", folder.id, folder.id]);
          expect(within(browser).getByRole("grid", { name: "快照中的文件" })).toHaveFocus();
          within(browser).getByRole("radio", { name: "全部" }).focus();
          release();
        } else {
          await user.click(retry);
        }
        if (mode === "leave") {
          await waitFor(() => expect(retrySignal).toBeDefined());
          const crumbs = within(browser).getByRole("navigation", { name: "快照中的位置" });
          await user.click(within(crumbs).getAllByRole("button")[0]);
          await waitFor(() => expect(retrySignal?.aborted).toBe(true));
          expect(await within(browser).findByRole("button", { name: folder.name })).toBeInTheDocument();
          expect(within(browser).queryByText(plan.name)).toBeNull();
        } else {
          expect(await within(browser).findByText(plan.name)).toBeInTheDocument();
          if (mode === "keyboard") expect(within(browser).getByRole("radio", { name: "全部" })).toHaveFocus();
        }
        expect(reads).toEqual(mode === "leave" ? ["", folder.id, folder.id, ""] : ["", folder.id, folder.id]);
      } finally {
        release();
      }
    },
  );

  it("restores a folder with Enter without also opening its row", async () => {
    serve();
    const user = userEvent.setup();
    render(<BackupCenter userId={owner} isAdmin />);
    await user.click(
      within(await screen.findByRole("navigation", { name: "备份中心导航" })).getByRole("button", { name: "快照" }),
    );
    const browser = await screen.findByRole("region", { name: `快照 ${nightly.name}` });
    (await within(browser).findByRole("button", { name: "恢复 文档" })).focus();
    await user.keyboard("{Enter}");
    expect(await screen.findByRole("dialog", { name: "恢复文件夹" })).toBeTruthy();
    // The row did not open: the place in the snapshot is still its top.
    const place = within(browser).getByRole("navigation", { name: "快照中的位置", hidden: true });
    expect(within(place).queryByRole("button", { name: "文档", hidden: true })).toBeNull();
  });

  it.each(["success", "network error", "missing snapshot"] as const)(
    "checks what differs again after restoring a whole snapshot into a new folder (%s)",
    async (comparison) => {
      const removedFile: SnapshotEntry = {
        id: "entry:photo",
        snapshotId: nightly.id,
        name: "照片.jpg",
        kind: "file",
        sizeBytes: 4096,
        modifiedAt: hoursAgo(60),
        change: "removed",
      };
      const readme: SnapshotEntry = {
        id: "entry:readme",
        snapshotId: nightly.id,
        name: "说明.txt",
        kind: "file",
        sizeBytes: 12,
        modifiedAt: hoursAgo(60),
      };
      const restored = restores(({ body }) => ({
        id: "file:whole",
        spaceId: personal.id,
        name: body.name,
        kind: "directory",
        sizeBytes: 0,
        modifiedAt: hoursAgo(0),
      }));
      const rows: SnapshotEntry[] = [{ ...folder, change: "inside" }, removedFile, readme];
      const reloaded = vi.fn();
      let release = () => {};
      const pending = new Promise<void>((resolve) => (release = resolve));
      serve({ snapshotEntries: [...rows, plan] });
      server.use(
        ...restored.handlers,
        http.get("/api/v1/snapshots/{snapshotId}/entries", async ({ params, query, response }) => {
          if (!restored.sent.length || params.snapshotId !== nightly.id || query.get("parentId")) return;
          reloaded();
          if (reloaded.mock.calls.length === 1) {
            await pending;
            if (comparison === "network error") return HttpResponse.error();
            if (comparison === "missing snapshot") return response(404).json(apiError("not_found"));
          }
          // The whole restore made a copy; it did not change the original paths.
          return response(200).json({ items: rows });
        }),
      );
      const user = userEvent.setup();
      render(<BackupCenter userId={owner} isAdmin />);
      await user.click(
        within(await screen.findByRole("navigation", { name: "备份中心导航" })).getByRole("button", { name: "快照" }),
      );
      const browser = await screen.findByRole("region", { name: `快照 ${nightly.name}` });
      expect(await within(browser).findByText("内有变化")).toBeTruthy();
      expect(within(browser).getByText("已不在空间中")).toBeTruthy();
      expect(within(browser).getByText(/1 项已不在空间中/)).toBeTruthy();
      await user.click(within(browser).getByRole("radio", { name: /与现在不同/ }));
      expect(within(browser).queryByText("说明.txt")).toBeNull();
      expect(within(browser).getByText("照片.jpg")).toBeTruthy();

      await user.click(within(browser).getByRole("button", { name: "全部恢复" }));
      const dialog = await screen.findByRole("dialog", { name: "恢复整份快照" });
      const name = within(dialog).getByRole("textbox", { name: "恢复后的名称" }) as HTMLInputElement;
      expect(name.value).toMatch(/^定时快照 \d\d-\d\d \d\d\.\d\d$/);
      try {
        await user.click(within(dialog).getByRole("button", { name: "恢复" }));
        expect(await screen.findByText(`已恢复“${name.value}”到 个人空间`)).toBeTruthy();
        await waitFor(() => expect(reloaded).toHaveBeenCalledOnce());
        const differences = within(browser).getByRole("radio", { name: "与现在不同" });
        expect(differences).toHaveAttribute("aria-checked", "true");
        expect(within(browser).getByText("正在读取…")).toBeVisible();
        expect(within(browser).queryByText("这一层与现在的空间相同")).toBeNull();
        expect(within(browser).queryByText("照片.jpg")).toBeNull();

        // The separate "all" view can still use the immutable snapshot rows.
        await user.click(within(browser).getByRole("radio", { name: "全部" }));
        expect(within(browser).getByText("正在比对快照与现在的空间…")).toBeVisible();
        expect(within(browser).getByRole("link", { name: "下载 照片.jpg" })).toHaveAttribute(
          "href",
          `/api/v1/snapshots/${encodeURIComponent(nightly.id)}/entries/${encodeURIComponent(removedFile.id)}/content`,
        );
        expect(within(browser).getByRole("button", { name: "恢复 照片.jpg" })).toBeEnabled();
        expect(within(browser).queryByText("已不在空间中")).toBeNull();
        expect(within(browser).queryByText(/项已不在空间中/)).toBeNull();
        await user.click(differences);

        release();
        if (comparison !== "success") {
          expect(await within(browser).findByRole("alert")).toBeVisible();
          expect(within(browser).queryByText("这一层与现在的空间相同")).toBeNull();
          expect(within(browser).queryByText("已不在空间中")).toBeNull();

          await user.click(within(browser).getByRole("radio", { name: "全部" }));
          const historical = within(browser).queryByRole("link", { name: "下载 照片.jpg" });
          if (comparison === "network error") {
            expect(historical).toBeInTheDocument();
            expect(within(browser).getByRole("button", { name: "恢复 照片.jpg" })).toBeEnabled();
          } else {
            expect(historical).toBeNull();
            expect(within(browser).queryByRole("button", { name: "恢复 照片.jpg" })).toBeNull();
          }
          expect(within(browser).queryByText("已不在空间中")).toBeNull();
          await user.click(differences);
          if (comparison === "missing snapshot") {
            // A snapshot that is gone does not come back by reading it again.
            expect(within(browser).queryByRole("button", { name: "重试读取" })).toBeNull();
            expect(reloaded).toHaveBeenCalledOnce();
            expect(restored.sent).toEqual([{ snapshotId: nightly.id, body: { parentId: "", name: name.value } }]);
            return;
          }
          await user.click(within(browser).getByRole("button", { name: "重试读取" }));
          await waitFor(() => expect(reloaded).toHaveBeenCalledTimes(2));
        }
        expect(await within(browser).findByText("已不在空间中")).toBeVisible();
        expect(within(browser).getByRole("button", { name: "恢复 照片.jpg" })).toBeEnabled();
        expect(restored.sent).toEqual([{ snapshotId: nightly.id, body: { parentId: "", name: name.value } }]);
      } finally {
        release();
      }
    },
  );

  it.each(["original name", "renamed copy", "original name followed by a failed comparison"] as const)(
    "refreshes recently removed files after restoring to the %s",
    async (destination) => {
      const missing: RemovedEntry = {
        path: "照片.jpg",
        name: "照片.jpg",
        kind: "file",
        sizeBytes: 4096,
        fileCount: 1,
        snapshotId: nightly.id,
        snapshotName: nightly.name,
        origin: "scheduled",
        entryId: "entry:photo",
        lastSeenAt: nightly.createdAt,
      };
      const restored = restores(({ body }) => ({
        id: "file:restored",
        spaceId: personal.id,
        name: body.name,
        kind: "file",
        sizeBytes: missing.sizeBytes,
        modifiedAt: hoursAgo(0),
      }));
      const reloaded = vi.fn();
      let release = () => {};
      const pending = new Promise<void>((resolve) => (release = resolve));
      const name = destination === "renamed copy" ? "照片副本.jpg" : missing.name;
      serve({ removed: { [personal.id]: [missing] } });
      server.use(
        ...restored.handlers,
        http.get("/api/v1/spaces/{spaceId}/removed-entries", async ({ params, response }) => {
          if (params.spaceId !== personal.id || !restored.sent.length) return;
          reloaded();
          await pending;
          if (destination === "original name followed by a failed comparison" && reloaded.mock.calls.length === 1)
            return HttpResponse.error();
          return response(200).json({ items: destination === "renamed copy" ? [missing] : [], truncated: false });
        }),
      );
      const user = userEvent.setup();
      render(<BackupCenter userId={owner} isAdmin />);
      try {
        await user.click(await screen.findByRole("button", { name: "找回文件" }));
        await user.click(await screen.findByRole("button", { name: "恢复 照片.jpg" }));
        const dialog = within(await screen.findByRole("dialog", { name: "恢复文件" }));
        const submit = dialog.getByRole("button", { name: "恢复" });
        await waitFor(() => expect(submit).toBeEnabled());
        if (destination === "renamed copy") {
          const field = dialog.getByRole("textbox", { name: "恢复后的名称" });
          await user.clear(field);
          await user.type(field, name);
        }
        await user.click(submit);
        expect(await screen.findByText(`已恢复“${name}”到 个人空间`)).toBeVisible();
        await waitFor(() => expect(reloaded).toHaveBeenCalledOnce());
        expect(screen.getByText(/正在比对快照与现在的空间/)).toBeVisible();
        expect(screen.queryByRole("button", { name: "恢复 照片.jpg" })).toBeNull();
        expect(screen.queryByRole("link", { name: "下载 照片.jpg" })).toBeNull();

        release();
        if (destination === "original name followed by a failed comparison") {
          expect(await screen.findByText(/个人空间暂时无法比对/)).toBeVisible();
          expect(screen.queryByRole("button", { name: "恢复 照片.jpg" })).toBeNull();
          await user.click(screen.getByRole("button", { name: "重试比对" }));
          await waitFor(() => expect(reloaded).toHaveBeenCalledTimes(2));
        }
        if (destination !== "renamed copy") {
          expect(await screen.findByText("快照里的文件都还在")).toBeVisible();
          expect(screen.queryByRole("button", { name: "恢复 照片.jpg" })).toBeNull();
        } else {
          expect(await screen.findByRole("button", { name: "恢复 照片.jpg" })).toBeVisible();
        }
        expect(restored.sent).toEqual([
          { snapshotId: nightly.id, entryId: missing.entryId, body: { parentId: "", name } },
        ]);
      } finally {
        release();
      }
    },
  );

  it("keeps another space's comparison usable when a background restore finishes", async () => {
    const missing: RemovedEntry = {
      path: "照片.jpg",
      name: "照片.jpg",
      kind: "file",
      sizeBytes: 4096,
      fileCount: 1,
      snapshotId: nightly.id,
      snapshotName: nightly.name,
      origin: "scheduled",
      entryId: "entry:photo",
      lastSeenAt: nightly.createdAt,
    };
    const recipe: RemovedEntry = {
      ...missing,
      path: "菜谱.docx",
      name: "菜谱.docx",
      snapshotId: familyShot.id,
      entryId: "entry:recipe",
    };
    const reads = vi.spyOn(backupAPI, "listRemovedEntries");
    const readShared = () => reads.mock.calls.filter(([spaceId]) => spaceId === shared.id).length;
    const onRestore = vi.fn();
    let release = () => {};
    const saving = new Promise<void>((resolve) => (release = resolve));
    serve({ removed: { [personal.id]: [missing], [shared.id]: [recipe] } });
    server.use(
      http.post("/api/v1/snapshots/{snapshotId}/entries/{entryId}/restore", async ({ request, response }) => {
        onRestore(await request.json());
        await saving;
        return response(201).json({
          id: "file:restored",
          spaceId: personal.id,
          name: missing.name,
          kind: "file",
          sizeBytes: missing.sizeBytes,
          modifiedAt: hoursAgo(0),
        });
      }),
    );
    const user = userEvent.setup();
    render(<BackupCenter userId={owner} isAdmin />);
    try {
      await user.click(await screen.findByRole("button", { name: "找回文件" }));
      await user.click(await screen.findByRole("button", { name: "恢复 照片.jpg" }));
      const dialog = within(await screen.findByRole("dialog", { name: "恢复文件" }));
      const submit = dialog.getByRole("button", { name: "恢复" });
      await waitFor(() => expect(submit).toBeEnabled());
      await user.click(submit);
      await user.click(await dialog.findByRole("button", { name: "在后台继续" }));
      await user.click(screen.getByRole("radio", { name: "共享空间" }));
      await screen.findByRole("button", { name: "恢复 菜谱.docx" });
      const readsBefore = readShared();

      release();
      expect(await screen.findByText("已恢复“照片.jpg”到 个人空间")).toBeVisible();
      expect(screen.getByRole("button", { name: "恢复 菜谱.docx" })).toBeVisible();
      expect(readShared()).toBe(readsBefore);
      expect(onRestore.mock.calls).toEqual([[{ parentId: "", name: missing.name }]]);
    } finally {
      release();
      reads.mockRestore();
    }
  });

  it("lists what is gone from every space before anything is typed", async () => {
    const contracts: RemovedEntry = {
      path: "合同",
      name: "合同",
      kind: "directory",
      sizeBytes: 3_145_728,
      fileCount: 2,
      snapshotId: nightly.id,
      snapshotName: nightly.name,
      origin: "scheduled",
      entryId: "entry:contracts",
      lastSeenAt: nightly.createdAt,
      inTrash: true,
    };
    const photo: RemovedEntry = {
      path: "相片/照片.jpg",
      name: "照片.jpg",
      kind: "file",
      sizeBytes: 4096,
      fileCount: 1,
      snapshotId: manual.id,
      snapshotName: manual.name,
      origin: "manual",
      entryId: "entry:photo",
      lastSeenAt: manual.createdAt,
      goneBy: nightly.createdAt,
    };
    const recipe: RemovedEntry = {
      path: "家庭/菜谱.docx",
      name: "菜谱.docx",
      kind: "file",
      sizeBytes: 100,
      fileCount: 1,
      snapshotId: familyShot.id,
      snapshotName: familyShot.name,
      origin: "manual",
      entryId: "entry:recipe",
      lastSeenAt: familyShot.createdAt,
    };
    const restored = restores(() => ({
      id: "file:contracts",
      spaceId: personal.id,
      name: "合同",
      kind: "directory",
      sizeBytes: 0,
      modifiedAt: hoursAgo(0),
    }));
    const listed: string[] = [];
    const removed = { [personal.id]: [contracts, photo], [shared.id]: [recipe] };
    serve({ removed });
    server.use(
      ...restored.handlers,
      // Counts the lists asked for; answering nothing, it passes each on to serve's handler.
      http.get("/api/v1/spaces/{spaceId}/removed-entries", ({ params }) => {
        listed.push(params.spaceId);
      }),
    );
    const user = userEvent.setup();
    const openTrash = vi.fn();
    render(<BackupCenter userId={owner} isAdmin onOpenTrash={openTrash} />);
    await user.click(
      within(await screen.findByRole("navigation", { name: "备份中心导航" })).getByRole("button", { name: "找回文件" }),
    );

    const list = await screen.findByRole("region", { name: "最近删除或移走" });
    expect(within(list).getByText("2 个文件 · 3.0 MiB")).toBeTruthy();
    expect(within(list).getByText("个人空间 / 相片")).toBeTruthy();
    // Newest losses first, whichever space they were in.
    expect(
      within(list)
        .getAllByRole("listitem")
        .map((item) => item.querySelector("strong")?.firstChild?.textContent),
    ).toEqual(["合同", "照片.jpg", "菜谱.docx"]);
    expect(within(list).getByText("共享空间 / 家庭")).toBeTruthy();
    await user.click(within(list).getByRole("button", { name: "在回收站中" }));
    expect(openTrash).toHaveBeenCalledTimes(1);
    expect(within(list).getByRole("link", { name: "下载 照片.jpg" }).getAttribute("href")).toBe(
      `/api/v1/snapshots/${encodeURIComponent(manual.id)}/entries/${encodeURIComponent(photo.entryId)}/content`,
    );
    await user.click(within(list).getByRole("button", { name: "恢复 合同" }));
    const dialog = await screen.findByRole("dialog", { name: "恢复文件夹" });
    // The recycle bin holds what it was when deleted, newer than the snapshot.
    expect(within(dialog).getByText(/回收站里还有它/)).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "去回收站还原" })).toBeTruthy();
    await waitFor(() => expect(within(dialog).getByText("原位置")).toBeTruthy());
    await user.click(within(dialog).getByRole("button", { name: "恢复" }));
    expect(await screen.findByText("已恢复“合同”到 个人空间")).toBeTruthy();
    expect(restored.sent).toEqual([
      { snapshotId: nightly.id, entryId: contracts.entryId, body: { parentId: "", name: "合同" } },
    ]);
    // The restore reloads the list.
    await waitFor(() => expect(listed.filter((spaceId) => spaceId === personal.id)).toHaveLength(2));

    // Narrowed to one space, the others' items leave the list.
    await user.click(screen.getByRole("radio", { name: "个人空间" }));
    await waitFor(() => expect(screen.queryByText("菜谱.docx")).toBeNull());
    expect(await screen.findByText("照片.jpg")).toBeTruthy();

    // So does one that another window made, such as the recycle bin.
    removed[personal.id] = [contracts];
    act(() => announceRestored(personal.id));
    await waitFor(() => expect(screen.queryByText("照片.jpg")).toBeNull());
    expect(await screen.findByText("合同")).toBeTruthy();
  });

  it("does not restore until the destination listing confirms the name", async () => {
    serve();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reads = 0;
    let writes = 0;
    server.use(
      http.get("/api/v1/spaces/{spaceId}/entries", async ({ query, response }) => {
        if (query.get("parentId") !== liveDocs.id) return;
        if (++reads === 1) {
          await pending;
          return response(423).json(apiError("volume_unavailable"));
        }
        return response(200).json({
          items: [{ ...liveDocs, id: "file:clash", parentId: liveDocs.id, name: "计划.DOCX", kind: "file" }],
        });
      }),
      http.post("/api/v1/snapshots/{snapshotId}/entries/{entryId}/restore", ({ response }) => {
        writes++;
        return response(409).json(apiError("name_conflict"));
      }),
    );
    const user = userEvent.setup();
    render(<BackupCenter userId={owner} isAdmin />);
    await user.click(
      within(await screen.findByRole("navigation", { name: "备份中心导航" })).getByRole("button", { name: "快照" }),
    );
    const browser = await screen.findByRole("region", { name: `快照 ${nightly.name}` });
    await user.click(await within(browser).findByRole("button", { name: "文档" }));
    await user.click(await within(browser).findByRole("button", { name: "恢复 计划.docx" }));
    const dialog = within(await screen.findByRole("dialog", { name: "恢复文件" }));
    const submit = dialog.getByRole("button", { name: "恢复" });
    try {
      await waitFor(() => expect(reads).toBe(1));
      expect(submit).toBeDisabled();
    } finally {
      release();
    }
    expect(await dialog.findByRole("alert")).toHaveTextContent("无法读取恢复位置");
    expect(submit).toBeDisabled();
    await user.click(dialog.getByRole("textbox", { name: "恢复后的名称" }));
    await user.keyboard("{Enter}");
    expect(writes).toBe(0);
    await user.click(dialog.getByRole("button", { name: "重试读取" }));
    expect(await dialog.findByText(/原位置已有/)).toBeVisible();
    expect(submit).toBeEnabled();
    expect(reads).toBe(2);
    expect(writes).toBe(0);
  });

  it("does not skip comparison after an empty snapshot list fails to refresh", async () => {
    serve({ snapshots: [] });
    let fail = false;
    server.use(
      http.get("/api/v1/spaces/{spaceId}/snapshots", ({ params, response }) => {
        if (fail && params.spaceId === personal.id)
          return response.untyped(Response.json(apiError("volume_unavailable"), { status: 423 }));
      }),
      http.get("/api/v1/spaces/{spaceId}/removed-entries", ({ params, response }) =>
        params.spaceId === personal.id
          ? response(423).json(apiError("volume_unavailable"))
          : response(200).json({ items: [], truncated: false }),
      ),
    );
    const user = userEvent.setup();
    render(<BackupCenter userId={owner} isAdmin />);
    const nav = within(await screen.findByRole("navigation", { name: "备份中心导航" }));
    await user.click(nav.getByRole("button", { name: "找回文件" }));
    expect(await screen.findByText("所有空间还没有快照")).toBeVisible();
    fail = true;
    await user.click(nav.getByRole("button", { name: "快照" }));
    await user.click(screen.getByRole("button", { name: "刷新快照" }));
    expect(await screen.findByText(/恢复后才能浏览快照/)).toBeVisible();
    await user.click(nav.getByRole("button", { name: "找回文件" }));
    expect(await screen.findByRole("button", { name: "重试比对" })).toBeVisible();
    expect(screen.queryByText("所有空间还没有快照")).toBeNull();
  });

  it("suggests a new name before restoring when the original folder already has one", async () => {
    const restored = restores(({ body }) => ({
      id: "file:copy",
      spaceId: personal.id,
      parentId: liveDocs.id,
      name: body.name,
      kind: "file",
      sizeBytes: 2048,
      modifiedAt: hoursAgo(0),
    }));
    serve({
      entries: [
        liveDocs,
        {
          id: "file:plan",
          spaceId: personal.id,
          parentId: liveDocs.id,
          name: "计划.DOCX",
          kind: "file",
          sizeBytes: 10,
          modifiedAt: hoursAgo(1),
        },
      ],
    });
    server.use(...restored.handlers);
    const showInFiles = vi.fn();
    const user = userEvent.setup();
    render(<BackupCenter userId={owner} isAdmin onShowInFiles={showInFiles} />);
    await user.click(
      within(await screen.findByRole("navigation", { name: "备份中心导航" })).getByRole("button", { name: "快照" }),
    );
    const browser = await screen.findByRole("region", { name: `快照 ${nightly.name}` });
    await user.click(await within(browser).findByRole("button", { name: "文档" }));
    await user.click(await within(browser).findByRole("button", { name: "恢复 计划.docx" }));

    const dialog = await screen.findByRole("dialog", { name: "恢复文件" });
    const name = within(dialog).getByRole("textbox", { name: "恢复后的名称" }) as HTMLInputElement;
    await waitFor(() => expect(name.value).toMatch(/^计划 \(恢复 \d\d-\d\d \d\d\.\d\d\)\.docx$/));
    expect(within(dialog).getByText(/原位置已有“计划.docx”/)).toBeTruthy();
    // Typing the taken name back is caught before anything is sent.
    await user.clear(name);
    await user.type(name, "计划.docx");
    expect(within(dialog).getByRole("alert").textContent).toContain("已有名为“计划.docx”的项目");
    expect((within(dialog).getByRole("button", { name: "恢复" }) as HTMLButtonElement).disabled).toBe(true);
    await user.click(within(dialog).getByRole("button", { name: /^改用/ }));
    await user.click(within(dialog).getByRole("button", { name: "恢复" }));

    const toast = await screen.findByText(/已恢复“计划 \(恢复/);
    expect(restored.sent).toEqual([
      { snapshotId: nightly.id, entryId: plan.id, body: { parentId: liveDocs.id, name: name.value } },
    ]);
    await user.click(
      within(toast.closest<HTMLElement>("[role=status]")!).getByRole("button", { name: "在文件管理中显示" }),
    );
    expect(showInFiles).toHaveBeenCalledWith({
      spaceId: personal.id,
      spaceKind: "private",
      folders: [{ id: liveDocs.id, name: "文档" }],
    });
  });

  it("does not report a complete search when one space is unavailable and the other has no match", async () => {
    let sharedOffline = true;
    const searched: string[] = [];
    serve();
    server.use(
      http.get("/api/v1/spaces/{spaceId}/snapshot-search", ({ params, response }) => {
        searched.push(params.spaceId);
        return params.spaceId === shared.id && sharedOffline
          ? HttpResponse.error()
          : response(200).json({ items: [], truncated: false });
      }),
    );
    const user = userEvent.setup();
    render(<BackupCenter userId={owner} isAdmin />);
    await user.click(await screen.findByRole("button", { name: "找回文件" }));
    await user.type(screen.getByRole("textbox", { name: "在快照中查找" }), "合同");
    expect(await screen.findByText(/共享空间暂时无法查找/)).toBeTruthy();
    expect(screen.queryByText("没有找到“合同”")).toBeNull();
    expect(screen.getByText("在已查找的空间中没有找到“合同”")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "重试查找" }));
    await waitFor(() => expect(searched).toHaveLength(3));
    expect(await screen.findByText(/共享空间暂时无法查找/)).toBeTruthy();
    expect(screen.queryByText("没有找到“合同”")).toBeNull();
    sharedOffline = false;
    await user.click(screen.getByRole("button", { name: "重试查找" }));
    expect(await screen.findByText("没有找到“合同”")).toBeTruthy();
    expect(screen.queryByText(/共享空间暂时无法查找/)).toBeNull();
    expect(searched.sort()).toEqual([personal.id, shared.id, shared.id, shared.id]);
  });

  it("does not say all files are present when only the newest snapshots were compared", async () => {
    serve();
    server.use(
      http.get("/api/v1/spaces/{spaceId}/removed-entries", ({ params, response }) =>
        response(200).json({ items: [], truncated: params.spaceId === personal.id }),
      ),
    );
    const user = userEvent.setup();
    render(<BackupCenter userId={owner} isAdmin />);
    await user.click(await screen.findByRole("button", { name: "找回文件" }));
    expect(await screen.findByText("已比对的快照中没有最近删除或移走的项目")).toBeTruthy();
    expect(screen.getByText(/只比对了较新的快照/)).toBeTruthy();
    expect(screen.queryByText("快照里的文件都还在")).toBeNull();
    expect(screen.queryByRole("button", { name: "重试比对" })).toBeNull();
  });

  it("does not say all files are present when a space could not be compared", async () => {
    let sharedOffline = true;
    serve();
    server.use(
      http.get("/api/v1/spaces/{spaceId}/removed-entries", ({ params, response }) =>
        params.spaceId === shared.id && sharedOffline
          ? response(423).json(apiError("volume_unavailable"))
          : response(200).json({ items: [], truncated: false }),
      ),
    );
    const user = userEvent.setup();
    render(<BackupCenter userId={owner} isAdmin />);
    await user.click(await screen.findByRole("button", { name: "找回文件" }));
    expect(await screen.findByText(/共享空间暂时无法比对/)).toBeTruthy();
    expect(screen.queryByText("快照里的文件都还在")).toBeNull();
    expect(screen.getByText("已比对的空间没有最近删除或移走的项目")).toBeTruthy();

    sharedOffline = false;
    await user.click(screen.getByRole("button", { name: "重试比对" }));
    expect(await screen.findByText("快照里的文件都还在")).toBeTruthy();
  });

  it("finds every version of a file and says when it is gone from the space", async () => {
    const match: SnapshotMatch = {
      path: "文档/计划.docx",
      name: "计划.docx",
      kind: "file",
      inSpace: false,
      versions: [
        {
          snapshotId: nightly.id,
          snapshotName: nightly.name,
          origin: "scheduled",
          createdAt: nightly.createdAt,
          entryId: plan.id,
          sizeBytes: 2048,
          modifiedAt: hoursAgo(40),
          snapshots: 2,
          oldestAt: manual.createdAt,
        },
        {
          snapshotId: "snapshot:old",
          snapshotName: "旧",
          origin: "manual",
          createdAt: hoursAgo(200),
          entryId: "entry:old",
          sizeBytes: 1024,
          snapshots: 1,
          oldestAt: hoursAgo(200),
        },
      ],
    };
    const current: SnapshotMatch = {
      path: "共享资料/计划书.pdf",
      name: "计划书.pdf",
      kind: "file",
      inSpace: true,
      versions: [
        {
          snapshotId: familyShot.id,
          snapshotName: familyShot.name,
          origin: "manual",
          createdAt: familyShot.createdAt,
          entryId: "entry:book",
          sizeBytes: 64,
          snapshots: 1,
          oldestAt: familyShot.createdAt,
          current: true,
        },
      ],
    };
    serve({ matches: { [personal.id]: [match], [shared.id]: [current] } });
    const user = userEvent.setup();
    render(<BackupCenter userId={owner} isAdmin />);
    await user.click(
      within(await screen.findByRole("navigation", { name: "备份中心导航" })).getByRole("button", { name: "找回文件" }),
    );
    await user.type(screen.getByRole("textbox", { name: "在快照中查找" }), "计划");

    const result = await screen.findByText("已不在空间中");
    const card = result.closest("li")!;
    expect(within(card).getByText("个人空间 / 文档")).toBeTruthy();
    expect(within(card).getByText("2 个版本")).toBeTruthy();
    expect(within(card).getByText(/保存在 2 份快照中/)).toBeTruthy();
    expect(within(card).getAllByRole("link", { name: "下载这个版本的 计划.docx" })[0].getAttribute("href")).toBe(
      `/api/v1/snapshots/${encodeURIComponent(nightly.id)}/entries/${encodeURIComponent(plan.id)}/content`,
    );
    // The search covers every space; the version the space holds now has nothing to restore.
    const sharedCard = (await screen.findByText("共享空间 / 共享资料")).closest("li")!;
    expect(within(sharedCard).getByText("当前版本")).toBeTruthy();
    expect(within(sharedCard).queryByRole("button", { name: "恢复" })).toBeNull();
    await user.click(screen.getByRole("radio", { name: "个人空间" }));
    expect(screen.queryByText("共享空间 / 共享资料")).toBeNull();
    expect(await screen.findByText("个人空间 / 文档")).toBeTruthy();
  });
});

describe("diskCoverage", () => {
  const volume = (overrides: Partial<Volume>): Volume => ({
    id: "volume:data",
    diskIds: ["disk:a", "disk:b"],
    layout: "mirror",
    state: "available",
    ...overrides,
  });

  it("calls only a mirror with both disks and every copy made safe from one failed disk", () => {
    expect(diskCoverage(volume({}))).toMatchObject({ safe: true, badge: "已防护" });
    expect(diskCoverage(volume({ state: "degraded" }))).toMatchObject({ safe: false, replace: true });
    expect(diskCoverage(volume({ state: "unavailable", missingDisks: [{ id: "disk:b" }] }))).toMatchObject({
      safe: false,
      badge: "缺少一块硬盘",
      replace: false,
    });
    // Without either disk no file has a copy left to count on.
    const both = diskCoverage(volume({ state: "unavailable", missingDisks: [{ id: "disk:a" }, { id: "disk:b" }] }));
    expect(both).toMatchObject({ safe: false, badge: "缺少 2 块硬盘", replace: false });
    expect(both.text).toContain("请接回硬盘");
    const readOnly = diskCoverage(volume({ state: "read_only", missingDisks: [{ id: "disk:b" }] }));
    expect(readOnly.replace).toBe(false);
    expect(readOnly.text).toContain("无法确认");
    const three = { diskIds: ["disk:a", "disk:b", "disk:c"] };
    expect(diskCoverage(volume(three)).text).not.toContain("两块硬盘都坏");
    expect(diskCoverage(volume({ ...three, state: "degraded" })).text).not.toContain("每个文件只有一份");
    expect(diskCoverage(volume({ restoring: true }))).toMatchObject({ safe: false, badge: "正在恢复冗余" });
    // Offline with both disks seen, it has not shown that the copies are whole.
    expect(diskCoverage(volume({ state: "unavailable" }))).toMatchObject({ safe: false, badge: "无法确认" });
    expect(diskCoverage(volume({ state: "read_only" })).text).toBe(
      "数据卷变为只读，恢复正常后才能确认每个文件是否有两份。",
    );
    expect(diskCoverage(volume({ conversion: { state: "running", convertedBytes: 1, totalBytes: 2 } }))).toMatchObject({
      safe: false,
      badge: "正在转为镜像",
    });
  });

  it("says what each layout without a second copy loses", () => {
    expect(diskCoverage(volume({ layout: "single", diskIds: ["disk:a"] })).text).toBe(
      "数据卷为单盘，硬盘损坏会丢失全部文件，快照也一起丢失。",
    );
    expect(diskCoverage(volume({ layout: "span" })).text).toContain("那块盘上的文件会丢失");
    expect(diskCoverage(volume({ layout: "stripe" })).text).toContain("几乎所有文件都会丢失");
    expect(diskCoverage(volume({ layout: "stripe" })).badge).toBe("尚未防护");
  });

  it("claims nothing while the volume is unknown", () => {
    expect(diskCoverage(undefined)).toEqual({
      safe: false,
      text: "快照和文件保存在同一个数据卷上，数据卷损坏时会一起丢失。",
    });
    expect(diskCoverage(null).badge).toBeUndefined();
  });
});
