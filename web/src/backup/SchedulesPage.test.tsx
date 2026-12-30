import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse } from "msw";
import { describe, expect, it } from "vitest";

import { aMinuteLater, hoursAgo, manual, openCenter, personal, serve, shared } from "../test/backupCenter";
import { deferred } from "../test/deferred";
import { schedule, scheduleSaves } from "../test/handlers/backup";
import { apiError, http, server } from "../test/server";
import type { SnapshotSchedule } from "./api";

const path = "/api/v1/spaces/{spaceId}/snapshot-schedule";
const none = { hourly: 0, daily: 0, weekly: 0, monthly: 0 };
// What saving the personal space's schedule sends: 标准 at 03:00.
const daily = {
  spaceId: personal.id,
  enabled: true,
  frequency: "daily",
  time: "03:00",
  weekday: 0,
  keep: 14,
  retention: "count",
  tiers: none,
};

// open shows the page with the personal space's schedule, by default 标准 at
// 03:00, and the shared one's. device changes what the NAS holds; sent is what was saved.
async function open(own: Partial<SnapshotSchedule> = {}, other: Partial<SnapshotSchedule> = {}) {
  const schedules = [schedule(personal, { enabled: true, ...own }), schedule(shared, other)];
  serve({ schedules });
  const sent = scheduleSaves(schedules);
  const device = (settings: Partial<SnapshotSchedule>) => (schedules[0] = { ...schedules[0], ...settings });
  const center = await openCenter("定时快照", { isAdmin: other.canManage !== false });
  const card = within(await screen.findByRole("region", { name: "个人空间的定时快照" }));
  const press = (name: string | RegExp, role = "button") => center.user.click(card.getByRole(role, { name }));
  // Not from card, which is gone once another page was shown.
  const hour = () => screen.getByRole("combobox", { name: "小时" });
  const editHour = (value: string) => fireEvent.change(hour(), { target: { value } });
  return { ...center, card, press, hour, editHour, device, sent };
}

describe("setting a schedule", () => {
  it("saves the frequency, day and time of one's own only when asked", async () => {
    const { card, press, sent } = await open({ enabled: false });
    expect(card.getByText("开启后每天自动拍一份快照，误删、改坏的文件都能找回。")).toBeVisible();
    await press("开启个人空间的定时快照", "switch");
    // A new schedule starts on the default plan; the editor is behind 自定义.
    expect(card.getByRole("radio", { name: /^标准/ })).toBeChecked();
    expect(card.queryByRole("radio", { name: "每周" })).toBeNull();
    await press(/^自定义/, "radio");
    await press("每周", "radio");
    expect(card.getByRole("spinbutton", { name: "保留份数" })).toHaveValue(8);
    await press("周五", "radio");
    expect(card.getByRole("radio", { name: "周五" })).toBeChecked();
    fireEvent.change(card.getByRole("combobox", { name: "小时" }), { target: { value: "22" } });
    fireEvent.change(card.getByRole("combobox", { name: "分钟" }), { target: { value: "35" } });
    expect(card.getByText("将每周五 22:35 自动拍一份，可回到最近 8 周内的任一份")).toBeVisible();
    expect(sent).toEqual([]);
    await press("保存");
    expect(await screen.findByText("个人空间将每周五 22:35拍摄快照")).toBeVisible();
    expect(sent).toEqual([{ ...daily, frequency: "weekly", time: "22:35", weekday: 5, keep: 8 }]);
    expect(card.queryByRole("button", { name: "保存" })).toBeNull();
  });

  it("saves a plan at the time already set, and puts back what was saved", async () => {
    const { card, press, sent } = await open({ time: "02:30" });
    await press(/^频繁/, "radio");
    expect(card.getByRole("combobox", { name: "分钟" })).toHaveValue("30");
    expect(card.queryByRole("combobox", { name: "小时" })).toBeNull();
    await press("还原");
    expect(card.getByRole("radio", { name: /^标准/ })).toBeChecked();
    expect(card.queryByRole("button", { name: "保存" })).toBeNull();
    await press(/^频繁/, "radio");
    await press("保存");
    expect(await screen.findByText("个人空间将每小时第 30 分拍摄快照")).toBeVisible();
    const tiers = { hourly: 24, daily: 14, weekly: 8, monthly: 12 };
    expect(sent).toEqual([{ ...daily, frequency: "hourly", time: "02:30", keep: 24, retention: "tiered", tiers }]);
  });

  it("reaches far back with tiered retention, keeping fewer snapshots the older they are", async () => {
    const { card, press, sent } = await open();
    const value = (name: string) => card.getByRole<HTMLInputElement>("spinbutton", { name }).value;
    expect(card.getByRole("img", { name: "保留 14 份定时快照，最早约 14 天前" })).toBeVisible();
    // 长期 is tiered retention under its plain name, with nothing to tune.
    await press(/^长期/, "radio");
    expect(card.queryByRole("spinbutton")).toBeNull();
    expect(card.getByRole("img", { name: "保留约 31 份定时快照，最早约 1 年前" })).toBeVisible();
    await press(/^自定义/, "radio");
    expect(card.getByRole("radio", { name: "智能保留" })).toBeChecked();
    expect([value("保留最近几天"), value("保留最近几周"), value("保留最近几个月")]).toEqual(["14", "8", "12"]);
    expect(card.queryByRole("spinbutton", { name: "保留最近几小时" })).toBeNull();

    // Hourly snapshots add a day of hours to the suggested tiers.
    await press("每小时", "radio");
    expect(value("保留最近几小时")).toBe("24");
    await press("保留最近几周减一");
    expect(card.getByText("越近越密，最远可回到约 12 个月前，最多 57 份")).toBeVisible();
    // Seven weeks reach farther back than one month.
    fireEvent.change(card.getByRole("spinbutton", { name: "保留最近几个月" }), { target: { value: "1" } });
    expect(card.getByText("越近越密，最远可回到约 7 周前，最多 46 份")).toBeVisible();
    await press("保存");
    const tiers = { hourly: 24, daily: 14, weekly: 7, monthly: 1 };
    await waitFor(() =>
      expect(sent).toEqual([{ ...daily, frequency: "hourly", keep: 24, retention: "tiered", tiers }]),
    );
  });

  it("closes a schedule and keeps its settings", async () => {
    const { card, press, sent } = await open({ lastRun: { at: hoursAgo(9), status: "succeeded" } });
    await press("开启个人空间的定时快照", "switch");
    expect(card.getByText("将关闭定时快照，已有快照会保留")).toBeVisible();
    await press("保存");
    expect(await screen.findByText("已关闭个人空间的定时快照")).toBeVisible();
    expect(sent).toEqual([{ ...daily, enabled: false }]);
    expect(card.getByText("已关闭")).toBeVisible();
  });

  it("takes the number typed after the count was cleared, and keeps the old one when none is", async () => {
    const { user, card, press } = await open();
    await press(/^自定义/, "radio");
    const keep = card.getByRole("spinbutton", { name: "保留份数" });
    await user.clear(keep);
    await user.type(keep, "30");
    expect(card.getByText("可回到最近 30 天内的任一份")).toBeVisible();
    await user.clear(keep);
    await user.tab();
    expect(keep).toHaveValue(30);
  });

  it.each([
    [false, "管理员尚未为共享空间开启定时快照；开启后你可以浏览和恢复其中的文件。"],
    [true, "共享空间的定时快照由管理员设置，你可以浏览和恢复其中的文件。"],
  ])("only shows a member the shared space's schedule (on: %s)", async (enabled, text) => {
    await open({}, { enabled, canManage: false });
    const card = within(await screen.findByRole("region", { name: "共享空间的定时快照" }));
    expect(card.getByRole("switch")).toBeDisabled();
    expect(card.getByText(text)).toBeVisible();
    expect(card.queryByRole("radio")).toBeNull();
    if (enabled) expect(card.getByText("每天 03:00")).toBeVisible();
  });
});

describe("what the schedule did", () => {
  it.each<[SnapshotSchedule["lastRun"], string]>([
    [{ at: hoursAgo(9), status: "succeeded" }, "上次：今天 03:00 成功"],
    [
      { at: hoursAgo(33), status: "failed", error: "volume_unavailable" },
      "上次：昨天 03:00 失败，数据卷当前不可用，请检查存储状态后重试",
    ],
    [{ at: hoursAgo(9), status: "failed", error: "snapshot_failed" }, "上次：今天 03:00 失败，快照创建失败"],
  ])("says how the last run ended: %j", async (lastRun, text) => {
    const { card } = await open({ lastRun, nextRunAt: hoursAgo(-1) });
    expect(card.getByText(text)).toBeVisible();
    expect(card.getByText("下次：今天 13:00")).toBeVisible();
  });

  it("offers a retry for the schedule it could not read and leaves the other usable", async () => {
    let failing = true;
    serve({ schedules: [schedule(personal), schedule(shared, { enabled: true })] });
    server.use(
      http.get(path, ({ params }) =>
        failing && params.spaceId === shared.id
          ? HttpResponse.json(apiError("request_failed"), { status: 503 })
          : undefined,
      ),
    );
    const { user } = await openCenter("定时快照");
    expect(await screen.findByText("无法读取共享空间的定时快照设置。请求失败，请稍后重试")).toBeVisible();
    expect(screen.queryByText("正在读取共享空间的设置…")).toBeNull();
    expect(screen.getByRole("switch", { name: "开启个人空间的定时快照" })).toBeEnabled();
    failing = false;
    await user.click(screen.getByRole("button", { name: "重试读取共享空间的保护状态" }));
    expect(await screen.findByRole("switch", { name: "开启共享空间的定时快照" })).toBeChecked();
    failing = true;
    await aMinuteLater();
    expect(
      await screen.findByText("无法读取共享空间的定时快照设置。请求失败，请稍后重试下方仍显示上次读取的设置。"),
    ).toBeVisible();
    expect(screen.getByRole("switch", { name: "开启共享空间的定时快照" })).toBeChecked();
  });
});

describe("a draft while the device's settings change", () => {
  const changed = "设备上的设置已更新，草稿仍在。请先核对差异，或放弃草稿。";
  const comparison = "定时快照设置对照";

  it("is compared with them before it overwrites them", async () => {
    const { card, press, hour, editHour, device, sent } = await open();
    editHour("04");
    // The daily plan does not show the weekday, which saving would replace too.
    device({ keep: 30, weekday: 2 });
    await aMinuteLater();
    expect(await card.findByText(changed)).toBeVisible();
    expect(hour()).toHaveValue("04");
    expect(card.queryByRole("button", { name: "保存" })).toBeNull();
    expect(card.queryByRole("button", { name: "用草稿覆盖设置" })).toBeNull();

    await press("核对设置");
    const rows = within(card.getByRole("table", { name: comparison })).getAllByRole("row");
    expect(rows.map((row) => [...row.children].map((cell) => cell.textContent))).toEqual([
      ["项目", "设备最近读到的设置", "当前草稿"],
      ["时间", "03:00", "04:00"],
      ["星期", "周二", "周日"],
      ["保留份数", "30 份", "14 份"],
    ]);
    expect(sent).toEqual([]);
    await press("用草稿覆盖设置");
    expect(await screen.findByText("个人空间将每天 04:00拍摄快照")).toBeVisible();
    expect(sent).toEqual([{ ...daily, time: "04:00" }]);
    expect(card.queryByRole("table")).toBeNull();
  });

  it("is compared anew after either side changed again, and can be discarded", async () => {
    const { card, press, hour, editHour, device, sent } = await open();
    editHour("04");
    device({ keep: 30 });
    await aMinuteLater();
    await card.findByText(changed);
    await press("核对设置");
    device({ keep: 35, time: "06:00" });
    await aMinuteLater();
    await waitFor(() => expect(card.queryByRole("table", { name: comparison })).toBeNull());
    expect(card.queryByRole("button", { name: "用草稿覆盖设置" })).toBeNull();
    await press("核对设置");
    expect(card.getByRole("row", { name: "保留份数 35 份 14 份" })).toBeVisible();
    editHour("05");
    expect(card.queryByRole("table", { name: comparison })).toBeNull();

    await press("放弃草稿");
    expect(hour()).toHaveValue("06");
    expect(card.queryByText(changed)).toBeNull();
    expect(card.getByRole("spinbutton", { name: "保留份数" })).toHaveValue(35);
    expect(sent).toEqual([]);
    // Without a draft, the page follows the device.
    device({ time: "07:00" });
    await aMinuteLater();
    await waitFor(() => expect(hour()).toHaveValue("07"));
  });

  it("can still be saved after the schedule only ran", async () => {
    const { card, press, editHour, device, sent } = await open();
    editHour("04");
    device({ lastRun: { at: hoursAgo(0), status: "succeeded" }, nextRunAt: hoursAgo(-24), updatedAt: hoursAgo(1) });
    await aMinuteLater();
    expect(await card.findByText("上次：今天 12:00 成功")).toBeVisible();
    expect(card.queryByText(changed)).toBeNull();
    await press("保存");
    await waitFor(() => expect(sent).toEqual([{ ...daily, time: "04:00" }]));
  });

  it("stays saved when a reading that began before arrives late", async () => {
    const { go, press, editHour, hour } = await open();
    const held = deferred();
    const mine = ({ spaceId }: { spaceId: string }) => spaceId === personal.id;
    server.use(
      http.get("/api/v1/spaces/{spaceId}/snapshots", ({ params, response }) =>
        mine(params) ? response(200).json({ items: [manual] }) : undefined,
      ),
      http.get(path, async ({ params, response }) => {
        if (!mine(params)) return;
        await held.promise;
        return response(200).json(schedule(personal, { enabled: true }));
      }),
    );
    await aMinuteLater();
    editHour("04");
    await press("保存");
    await screen.findByText("个人空间将每天 04:00拍摄快照");
    await go("概览");
    held.resolve();
    const overview = within(screen.getByRole("region", { name: "个人空间" }));
    expect(await overview.findByText("共 1 份快照")).toBeVisible();
    expect(overview.getByText("定时 · 每天 04:00")).toBeVisible();
    await go("定时快照");
    expect(hour()).toHaveValue("04");
    // A reading that begins after the save counts again.
    await aMinuteLater();
    await waitFor(() => expect(hour()).toHaveValue("03"));
  });
});

describe("a schedule that was not saved", () => {
  const lost = "没有收到 NAS 的答复，请核对设置";

  it.each([
    ["a refusal", () => HttpResponse.json(apiError("validation_failed"), { status: 422 }), "填写的内容不符合要求"],
    ["a proxy's error", () => HttpResponse.json(apiError("request_failed"), { status: 503 }), lost],
    ["a partial reply", () => HttpResponse.json({ spaceId: personal.id, enabled: true }), lost],
    ["another space's reply", () => HttpResponse.json(schedule(shared)), lost],
  ])("keeps the draft after %s and can be saved again", async (_, answer, text) => {
    const { press, hour, editHour, sent } = await open();
    server.use(http.put(path, ({ response }) => response.untyped(answer()), { once: true }));
    editHour("04");
    await press("保存");
    expect(await screen.findByRole("alert")).toHaveTextContent(text);
    expect(screen.queryByText(/拍摄快照$/)).toBeNull();
    expect(hour()).toHaveValue("04");
    await press("保存");
    expect(await screen.findByText("个人空间将每天 04:00拍摄快照")).toBeVisible();
    expect(sent).toHaveLength(1);
  });

  it("waits for a reading of the schedule when that failed too", async () => {
    const { card, press, hour, editHour } = await open();
    let failing: string | undefined;
    server.use(
      http.put(path, () => {
        failing = "request_failed";
        return HttpResponse.error();
      }),
      http.get(path, () => (failing ? HttpResponse.json(apiError(failing), { status: 503 }) : undefined)),
    );
    editHour("04");
    await press("保存");
    const line = "没有收到 NAS 的答复，设置也没有更新";
    expect(await card.findByText(line)).toBeVisible();
    failing = "volume_unavailable";
    await press("重新读取");
    expect(await screen.findByText(/^无法读取个人空间的定时快照设置。数据卷当前不可用/)).toBeVisible();
    expect(card.getByRole("button", { name: "保存" })).toBeDisabled();
    failing = undefined;
    await press("重新读取");
    await waitFor(() => expect(card.queryByText(line)).toBeNull());
    expect(card.getByRole("button", { name: "保存" })).toBeEnabled();
    expect(hour()).toHaveValue("04");
  });
});
