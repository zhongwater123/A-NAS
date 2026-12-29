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

const refusal = (status: number, code: string) => () => Response.json({ error: { code, message: code } }, { status });
const lost = "没有收到 NAS 的答复，请核对设置";

it.each([
  { label: "a refusal", answer: refusal(422, "validation_failed"), text: "填写的内容不符合要求" },
  { label: "a refusal that can come after the write", answer: refusal(403, "forbidden"), text: "没有权限执行这项操作" },
  { label: "a proxy error", answer: refusal(503, "request_failed"), text: lost },
  { label: "a partial reply", answer: () => Response.json({ spaceId: ownSpace.id, enabled: true }), text: lost },
  { label: "another space's reply", answer: () => Response.json(schedule(sharedSpace)), text: lost },
])("keeps the draft after $label, reads that space's schedule once and can save again", async ({ answer, text }) => {
  const { user, reads, scheduleReadIds, writes, editHour, stop } = await setup(true);
  await screen.findByRole("region", { name: "共享空间的定时快照" });
  const before = reads.schedule;
  server.use(
    http.put("/api/v1/spaces/{spaceId}/snapshot-schedule", ({ response }) => response.untyped(answer()), {
      once: true,
    }),
  );
  try {
    editHour("04");
    await user.click(button("保存"));
    expect(await screen.findByRole("alert")).toHaveTextContent(text);
    expect(screen.queryByText(/个人空间将每天/)).toBeNull();
    expect(reads.schedule).toBe(before + 1);
    expect(scheduleReadIds.at(-1)).toBe(ownSpace.id);
    expect(hour()).toHaveValue("04");
    await user.click(button("保存"));
    expect(await screen.findByText("个人空间将每天 04:00拍摄快照")).toBeVisible();
    expect(writes).toHaveLength(1);
  } finally {
    stop();
  }
});

it("holds saving after no answer until the schedule could be read", async () => {
  const { user, writes, editHour, stop } = await setup();
  let failing = 0;
  server.use(
    http.put("/api/v1/spaces/{spaceId}/snapshot-schedule", () => {
      failing = 2;
      return Response.error();
    }),
    http.get("/api/v1/spaces/{spaceId}/snapshot-schedule", () => (failing-- > 0 ? Response.error() : undefined)),
  );
  try {
    editHour("04");
    await user.click(button("保存"));
    const line = "没有收到 NAS 的答复，设置也没有更新";
    expect(await card().findByText(line)).toBeVisible();
    expect(button("保存")).toBeDisabled();
    await user.click(button("重新读取"));
    await waitFor(() => expect(failing).toBe(0));
    expect(await card().findByText(line)).toBeVisible();
    expect(button("保存")).toBeDisabled();
    await user.click(button("重新读取"));
    await waitFor(() => expect(card().queryByText(line)).toBeNull());
    expect(button("保存")).toBeEnabled();
    expect(hour()).toHaveValue("04");
    expect(writes).toHaveLength(0);
  } finally {
    stop();
  }
});
