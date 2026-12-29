import { focusManager } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";

import { backupHandlers, schedule, scheduleSaves } from "../test/handlers/backup";
import { filesHandlers, ownSpace, sharedSpace } from "../test/handlers/files";
import { http, server } from "../test/server";
import type { SnapshotSchedule } from "./api";
import { BackupCenter } from "./BackupCenter";

const time = "2026-12-17T03:00:00Z";
const hour = () => screen.getByRole("combobox", { name: "小时" });
const card = () => within(screen.getByRole("region", { name: "个人空间的定时快照" }));
const button = (name: string) => card().getByRole("button", { name });
const current = () => card().getByRole("table", { name: "定时快照设置对照" });

async function setup(withShared = false) {
  const schedules = [schedule(ownSpace, { enabled: true })];
  const saves = scheduleSaves(schedules);
  const reads = { schedule: 0, snapshots: 0 };
  const scheduleReadIds: string[] = [];
  let now = Date.parse(time);
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  server.use(
    ...filesHandlers({ spaces: withShared ? [ownSpace, sharedSpace] : [ownSpace] }),
    ...backupHandlers({ schedules }),
  );
  server.use(
    saves.handler,
    http.get("/api/v1/spaces/{spaceId}/snapshot-schedule", ({ params, response }) => {
      scheduleReadIds.push(params.spaceId);
      if (params.spaceId === sharedSpace.id) return response(200).json(schedule(sharedSpace));
      reads.schedule++;
      return response(200).json(schedules[0]);
    }),
    http.get("/api/v1/spaces/{spaceId}/snapshots", ({ response }) => {
      reads.snapshots++;
      return response(200).json({ items: [] });
    }),
  );

  const refresh = async (settings: Partial<SnapshotSchedule>) => {
    const previous = { ...reads };
    schedules[0] = {
      ...schedules[0],
      ...settings,
      // A normal last-run marker also proves the mounted schedule has seen
      // these settings, even though it keeps the person's edited controls.
      lastRun: {
        at: new Date(now).toISOString(),
        status: previous.schedule % 2 ? "succeeded" : "failed",
      },
    };
    now += 61_000;
    await act(async () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    const label = previous.schedule % 2 ? /上次：.*成功/ : /上次：.*失败/;
    expect(await card().findByText(label)).toBeVisible();
    expect(reads).toEqual({ schedule: previous.schedule + 1, snapshots: previous.snapshots + 1 });
  };
  const user = userEvent.setup();
  render(<BackupCenter userId="user:owner" isAdmin />);
  await user.click(
    within(screen.getByRole("navigation", { name: "备份中心导航" })).getByRole("button", { name: "定时快照" }),
  );
  expect(await screen.findByRole("combobox", { name: "小时" })).toHaveValue("03");

  const stop = () => {
    focusManager.setFocused(undefined);
    clock.mockRestore();
  };
  const editHour = (value: string) => fireEvent.change(hour(), { target: { value } });
  return { user, refresh, reads, scheduleReadIds, writes: saves.sent, editHour, stop };
}

it("keeps a draft and requires a read-only comparison before overwriting observed settings", async () => {
  const { user, refresh, reads, writes, editHour, stop } = await setup();
  try {
    editHour("04");
    expect(button("保存")).toBeEnabled();

    // A normal confirmed read changes two persisted settings, one not
    // displayed by the daily plan editor.
    await refresh({ keep: 30, weekday: 2 });
    expect(hour()).toHaveValue("04");
    expect(card().queryByRole("button", { name: "保存" })).toBeNull();
    expect(card().queryByRole("button", { name: "用草稿覆盖设置" })).toBeNull();
    expect(card().getByText(/设置已更新，草稿仍在/)).toBeVisible();
    expect(writes).toHaveLength(0);

    const before = { ...reads };
    await user.click(button("核对设置"));
    const table = within(current());
    expect(table.getByRole("columnheader", { name: "设备最近读到的设置" })).toBeVisible();
    expect(table.getByRole("row", { name: /保留份数 30 份 14 份/ })).toBeVisible();
    expect(table.getByRole("row", { name: /时间 03:00 04:00/ })).toBeVisible();
    expect(table.getByRole("row", { name: /星期 周二 周日/ })).toBeVisible();
    expect(reads).toEqual(before);
    expect(writes).toHaveLength(0);

    await user.click(button("用草稿覆盖设置"));
    expect(await screen.findByText("个人空间将每天 04:00拍摄快照")).toBeVisible();
    expect(writes).toEqual([
      {
        enabled: true,
        frequency: "daily",
        time: "04:00",
        weekday: 0,
        keep: 14,
        retention: "count",
        tiers: { hourly: 0, daily: 0, weekly: 0, monthly: 0 },
      },
    ]);
    expect(reads).toEqual(before);
    expect(card().queryByRole("table", { name: "定时快照设置对照" })).toBeNull();
  } finally {
    stop();
  }
});

it("takes the number typed after the count was cleared, and keeps the old one when none is", async () => {
  const { user, stop } = await setup();
  try {
    await user.click(card().getByRole("radio", { name: /^自定义/ }));
    const keep = card().getByRole("spinbutton", { name: "保留份数" });
    await user.clear(keep);
    await user.type(keep, "30");
    expect(keep).toHaveValue(30);
    expect(card().getByText("可回到最近 30 天内的任一份")).toBeVisible();
    await user.clear(keep);
    await user.tab();
    expect(keep).toHaveValue(30);
  } finally {
    stop();
  }
});

it("withdraws an old comparison after a new read or draft edit, and discards without writing", async () => {
  const { user, refresh, reads, writes, editHour, stop } = await setup();
  try {
    editHour("04");
    await refresh({ keep: 30 });
    await user.click(button("核对设置"));
    expect(within(current()).getByRole("row", { name: /保留份数 30 份 14 份/ })).toBeVisible();

    await refresh({ keep: 35, time: "06:00" });
    expect(hour()).toHaveValue("04");
    expect(card().queryByRole("table", { name: "定时快照设置对照" })).toBeNull();
    expect(card().queryByRole("button", { name: "用草稿覆盖设置" })).toBeNull();
    expect(writes).toHaveLength(0);

    await user.click(button("核对设置"));
    expect(within(current()).getByRole("row", { name: /保留份数 35 份 14 份/ })).toBeVisible();
    expect(within(current()).getByRole("row", { name: /时间 06:00 04:00/ })).toBeVisible();

    editHour("05");
    expect(card().queryByRole("button", { name: "用草稿覆盖设置" })).toBeNull();
    await user.click(button("核对设置"));
    expect(within(current()).getByRole("row", { name: /时间 06:00 05:00/ })).toBeVisible();

    const before = { ...reads };
    await user.click(button("放弃草稿"));
    expect(hour()).toHaveValue("06");
    expect(card().getByRole("spinbutton", { name: "保留份数" })).toHaveValue(35);
    expect(card().queryByRole("button", { name: "核对设置" })).toBeNull();
    expect(reads).toEqual(before);
    expect(writes).toHaveLength(0);
  } finally {
    stop();
  }
});

it("does not confuse a new run or update timestamp with changed editable settings", async () => {
  const { user, refresh, writes, editHour, stop } = await setup();
  try {
    editHour("04");
    await refresh({
      nextRunAt: "2026-12-18T03:00:00Z",
      updatedAt: "2026-12-16T11:00:00Z",
    });
    expect(hour()).toHaveValue("04");
    expect(card().queryByRole("button", { name: "核对设置" })).toBeNull();
    await user.click(button("保存"));
    expect(await screen.findByText("个人空间将每天 04:00拍摄快照")).toBeVisible();
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ time: "04:00", keep: 14 });
  } finally {
    stop();
  }
});

it("clears an already adopted draft and follows the next confirmed read", async () => {
  const { user, refresh, writes, editHour, stop } = await setup();
  try {
    editHour("04");
    await refresh({ keep: 30 });
    await user.click(button("核对设置"));
    await refresh({ keep: 14, time: "04:00" });
    expect(hour()).toHaveValue("04");
    expect(card().queryByRole("button", { name: "用草稿覆盖设置" })).toBeNull();
    expect(card().queryByRole("button", { name: "保存" })).toBeNull();

    await refresh({ keep: 35, time: "06:00" });
    await waitFor(() => expect(hour()).toHaveValue("06"));
    expect(card().queryByRole("button", { name: "核对设置" })).toBeNull();
    expect(card().queryByRole("button", { name: "保存" })).toBeNull();
    expect(writes).toHaveLength(0);
  } finally {
    stop();
  }
});

it.each([
  { label: "partial HTTP 200", status: 200, partial: true, wrongSpace: false },
  { label: "wrong-space HTTP 200", status: 200, partial: false, wrongSpace: true },
  { label: "complete HTTP 202", status: 202, partial: false, wrongSpace: false },
  { label: "a service error HTTP 503", status: 503, partial: false, wrongSpace: false },
  { label: "a request timeout HTTP 408", status: 408, partial: false, wrongSpace: false },
  { label: "an access change HTTP 403", status: 403, partial: false, wrongSpace: false },
])("keeps the schedule draft after $label and only rereads when asked", async ({ status, partial, wrongSpace }) => {
  const { user, reads, scheduleReadIds, editHour, stop } = await setup(true);
  const other = within(await screen.findByRole("region", { name: "共享空间的定时快照" }));
  expect(other.getByRole("switch")).not.toBeChecked();
  let writes = 0;
  const readBefore = reads.schedule;
  const seen = scheduleReadIds.length;
  server.use(
    http.put("/api/v1/spaces/{spaceId}/snapshot-schedule", ({ response }) => {
      writes++;
      if (status >= 400) return response.untyped(Response.json({ error: { code: "request_failed" } }, { status }));
      return response.untyped(
        Response.json(
          partial
            ? { spaceId: ownSpace.id, enabled: true }
            : schedule(ownSpace, { enabled: true, time: "09:00", ...(wrongSpace && { spaceId: sharedSpace.id }) }),
          { status },
        ),
      );
    }),
  );
  try {
    editHour("04");
    await user.click(button("保存"));
    expect(await card().findByText(/无法确认保存结果，草稿仍在/)).toBeVisible();
    expect(hour()).toHaveValue("04");
    expect(button("保存")).toBeDisabled();
    expect(screen.queryByText(/个人空间将每天/)).not.toBeInTheDocument();
    expect(reads.schedule).toBe(readBefore);
    expect(scheduleReadIds.slice(seen)).toEqual([]);
    expect(other.getByRole("switch")).not.toBeChecked();
    expect(writes).toBe(1);
    if (status === 403) {
      const deniedReads: string[] = [];
      server.use(
        http.get("/api/v1/spaces/{spaceId}/snapshot-schedule", ({ params, response }) => {
          if (deniedReads.length) return;
          deniedReads.push(params.spaceId);
          return response(403).json({ error: { code: "forbidden", message: "not allowed" } });
        }),
      );
      await user.click(button("读取设备设置"));
      await waitFor(() => {
        expect(deniedReads).toEqual([ownSpace.id]);
        expect(button("读取设备设置")).toBeEnabled();
      });
      expect(button("保存")).toBeDisabled();
      expect(hour()).toHaveValue("04");
      expect(writes).toBe(1);
      expect(other.getByRole("switch")).not.toBeChecked();
    }
    await user.click(button("读取设备设置"));
    await waitFor(() => expect(button("保存")).toBeEnabled());
    expect(reads.schedule).toBe(readBefore + 1);
    expect(scheduleReadIds.slice(seen)).toEqual([ownSpace.id]);
    expect(other.getByRole("switch")).not.toBeChecked();
    expect(hour()).toHaveValue("04");
    editHour("05");
    expect(hour()).toHaveValue("05");
    expect(writes).toBe(1);
  } finally {
    stop();
  }
});

it.each([
  { code: "volume_unavailable", status: 423, notice: /无法确认保存结果，草稿仍在。数据卷当前不可用/ },
  { code: "not_allowed_for_vnas", status: 403, notice: undefined },
])("words a save that ends in $code", async ({ code, status, notice }) => {
  const { user, editHour, stop } = await setup(true);
  server.use(
    http.put("/api/v1/spaces/{spaceId}/snapshot-schedule", ({ response }) =>
      response.untyped(Response.json({ error: { code, message: code } }, { status })),
    ),
  );
  try {
    editHour("04");
    await user.click(button("保存"));
    if (notice) expect(await card().findByText(notice)).toBeVisible();
    else {
      // Refused before the request reached the schedule: the draft can be saved again.
      expect(await screen.findByRole("alert")).toBeVisible();
      expect(button("保存")).toBeEnabled();
      expect(card().queryByText(/无法确认保存结果/)).toBeNull();
    }
  } finally {
    stop();
  }
});
