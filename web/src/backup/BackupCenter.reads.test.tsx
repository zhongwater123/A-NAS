import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";

import { backupHandlers, schedule, scheduleSaves } from "../test/handlers/backup";
import { filesHandlers, ownSpace } from "../test/handlers/files";
import { apiError, http, server } from "../test/server";
import * as api from "./api";
import { BackupCenter } from "./BackupCenter";

const shot: api.Snapshot = {
  id: "snapshot:first",
  name: "整理前的定时快照",
  spaceId: ownSpace.id,
  origin: "scheduled",
  createdBy: "system",
  createdAt: "2026-10-12T03:00:00Z",
  fileCount: 2,
  sizeBytes: 1024,
};

function held() {
  let release = () => {};
  const result = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { result, release };
}

function renderBackup(schedules = [schedule(ownSpace, { enabled: true })]) {
  server.use(...filesHandlers({ spaces: [ownSpace] }), ...backupHandlers({ schedules, snapshots: [shot] }));
  const user = userEvent.setup();
  render(<BackupCenter userId="user:owner" isAdmin />);
  const nav = screen.getByRole("navigation", { name: "备份中心导航" });
  return { user, go: (name: string) => user.click(within(nav).getByRole("button", { name })) };
}

const hero = () => screen.getByRole("region", { name: "保护状态" });
const overviewCard = () => screen.getByRole("region", { name: "个人空间" });
const timeline = () => screen.getByRole("listbox", { name: "快照列表" });
const scheduleCard = () => screen.findByRole("region", { name: "个人空间的定时快照" });

it("opens the snapshot timeline before the plan loads without assuming management permission or coverage", async () => {
  const slow = held();
  const { go } = renderBackup();
  const reads = { snapshots: 0, schedule: 0, entries: 0 };
  server.use(
    http.get("/api/v1/spaces/{spaceId}/snapshots", ({ response }) => {
      reads.snapshots++;
      return response(200).json({ items: [shot] });
    }),
    http.get("/api/v1/spaces/{spaceId}/snapshot-schedule", async ({ response }) => {
      reads.schedule++;
      await slow.result;
      return response(200).json(schedule(ownSpace, { enabled: true, canManage: false }));
    }),
    http.get("/api/v1/snapshots/{snapshotId}/entries", ({ response }) => {
      reads.entries++;
      return response(200).json({ items: [] });
    }),
  );

  try {
    await go("快照");
    const browser = await screen.findByRole("region", { name: `快照 ${shot.name}` });
    expect(within(browser).getByRole("button", { name: "全部恢复" })).toBeVisible();
    expect(within(browser).queryByRole("button", { name: "长期保留" })).toBeNull();
    expect(within(browser).queryByRole("button", { name: "删除" })).toBeNull();
    await waitFor(() => expect(reads).toEqual({ snapshots: 1, schedule: 1, entries: 1 }));

    await go("概览");
    expect(hero()).toHaveAttribute("aria-busy", "true");
    expect(within(overviewCard()).getByText("正在读取…")).toBeVisible();
    expect(screen.getByText("正在检查保护状态…")).toBeVisible();

    await act(async () => slow.release());
    expect(await within(hero()).findByText("防误删已开启")).toBeVisible();
    expect(within(overviewCard()).getByText("定时 · 每天 03:00")).toBeVisible();
    expect(reads).toEqual({ snapshots: 1, schedule: 1, entries: 1 });
  } finally {
    slow.release();
  }
});

it("keeps a confirmed schedule save when the first snapshot read is still settling", async () => {
  const slow = held();
  const schedules = [schedule(ownSpace)];
  const save = scheduleSaves(schedules);
  const reads = { snapshots: 0, schedule: 0 };
  const { go, user } = renderBackup(schedules);
  server.use(
    save.handler,
    http.get("/api/v1/spaces/{spaceId}/snapshots", async ({ response }) => {
      reads.snapshots++;
      await slow.result;
      return response(200).json({ items: [shot] });
    }),
    http.get("/api/v1/spaces/{spaceId}/snapshot-schedule", ({ response }) => {
      reads.schedule++;
      return response(200).json(schedules[0]);
    }),
  );
  try {
    await go("定时快照");
    const card = await scheduleCard();
    await user.click(within(card).getByRole("switch"));
    await user.click(within(card).getByRole("button", { name: "保存" }));
    expect(await screen.findByText("个人空间将每天 03:00拍摄快照")).toBeVisible();

    await go("概览");
    expect(hero()).toHaveAttribute("aria-busy", "true");
    expect(within(overviewCard()).getByText("正在读取…")).toBeVisible();
    expect(within(hero()).queryByText("防误删已开启")).toBeNull();
    await act(async () => slow.release());

    expect(await within(hero()).findByText("防误删已开启")).toBeVisible();
    expect(within(overviewCard()).getByText("定时 · 每天 03:00")).toBeVisible();
    expect(reads).toEqual({ snapshots: 1, schedule: 1 });
    expect(save.sent).toHaveLength(1);
  } finally {
    slow.release();
  }
});

it("never replaces a newer timeline with an older read or a fully settled summary with a half-read refresh", async () => {
  const oldSnapshot = held();
  const oldPlan = held();
  const newPlan = held();
  const snapshotCalls = vi.spyOn(api, "listSnapshots");
  const scheduleCalls = vi.spyOn(api, "getSchedule");
  const reads = { snapshots: 0, schedule: 0 };
  const old = { ...shot, id: "snapshot:old", name: "较早刷新" };
  const latest = { ...shot, id: "snapshot:latest", name: "较新刷新" };
  const { go, user } = renderBackup();
  server.use(
    http.get("/api/v1/spaces/{spaceId}/snapshots", async ({ response }) => {
      const attempt = ++reads.snapshots;
      if (attempt === 2) await oldSnapshot.result;
      return response(200).json({ items: [attempt === 1 ? shot : attempt === 2 ? old : latest] });
    }),
    http.get("/api/v1/spaces/{spaceId}/snapshot-schedule", async ({ response }) => {
      const attempt = ++reads.schedule;
      if (attempt === 2) {
        await oldPlan.result;
        return response.untyped(Response.json(apiError("request_failed"), { status: 503 }));
      }
      if (attempt === 3) await newPlan.result;
      return response(200).json(schedule(ownSpace, { enabled: true, time: attempt === 1 ? "03:00" : "06:00" }));
    }),
  );

  try {
    expect(
      await within(await screen.findByRole("region", { name: "个人空间" })).findByText("定时 · 每天 03:00"),
    ).toBeVisible();
    await go("快照");
    const refresh = screen.getByRole("button", { name: "刷新快照" });
    await user.click(refresh);
    await waitFor(() => expect(reads).toEqual({ snapshots: 2, schedule: 2 }));
    await user.click(refresh);
    expect(
      await within(await screen.findByRole("listbox", { name: "快照列表" })).findByText(latest.name),
    ).toBeVisible();

    await act(async () => {
      oldSnapshot.release();
      await snapshotCalls.mock.results[1]?.value;
    });
    expect(within(timeline()).getByText(latest.name)).toBeVisible();
    expect(within(timeline()).queryByText(old.name)).toBeNull();

    await go("概览");
    expect(hero()).toHaveAttribute("aria-busy", "false");
    expect(within(overviewCard()).getByText("定时 · 每天 03:00")).toBeVisible();
    expect(within(overviewCard()).queryByText("定时 · 每天 06:00")).toBeNull();
    await act(async () => newPlan.release());
    expect(await within(overviewCard()).findByText("定时 · 每天 06:00")).toBeVisible();
    await act(async () => {
      oldPlan.release();
      await Promise.allSettled([scheduleCalls.mock.results[1]?.value]);
    });
    expect(within(overviewCard()).getByText("定时 · 每天 06:00")).toBeVisible();
    expect(within(overviewCard()).queryByText(/无法读取定时快照设置/)).toBeNull();
    expect(reads).toEqual({ snapshots: 3, schedule: 3 });
  } finally {
    oldSnapshot.release();
    oldPlan.release();
    newPlan.release();
    snapshotCalls.mockRestore();
    scheduleCalls.mockRestore();
  }
});

it("shows a schedule read failure beside its cached settings before a slow snapshot refresh finishes", async () => {
  const slow = held();
  const { go, user } = renderBackup();

  try {
    expect(
      await within(await screen.findByRole("region", { name: "个人空间" })).findByText("定时 · 每天 03:00"),
    ).toBeVisible();
    await go("快照");
    server.use(
      http.get("/api/v1/spaces/{spaceId}/snapshots", async ({ response }) => {
        await slow.result;
        return response(200).json({ items: [shot] });
      }),
      http.get("/api/v1/spaces/{spaceId}/snapshot-schedule", ({ response }) =>
        response.untyped(Response.json(apiError("request_failed"), { status: 503 })),
      ),
    );
    await user.click(screen.getByRole("button", { name: "刷新快照" }));
    await go("定时快照");
    expect(await screen.findByText(/下方仍显示上次读取的设置/)).toBeVisible();
    expect(within(await scheduleCard()).getByRole("switch")).toHaveAttribute("aria-checked", "true");

    await go("概览");
    expect(within(overviewCard()).getByText("定时 · 每天 03:00")).toBeVisible();
    expect(within(overviewCard()).queryByText(/无法读取定时快照设置/)).toBeNull();
    await act(async () => slow.release());
    expect(await within(overviewCard()).findByText(/无法读取定时快照设置/)).toBeVisible();
  } finally {
    slow.release();
  }
});
