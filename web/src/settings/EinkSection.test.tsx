import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import type { EinkScreen } from "../api.generated";
import { session } from "../test/fixtures";
import { einkHandlers, einkScreen } from "../test/handlers/eink";
import { apiError, http, server } from "../test/server";
import { fixToday } from "../test/today";
import { EinkSection } from "./EinkSection";

fixToday();
beforeEach(() => setSession(session()));
afterEach(() => setSession());

function open(...screens: EinkScreen[]) {
  const eink = einkHandlers(screens);
  server.use(...eink.handlers);
  render(<EinkSection />);
  return eink;
}

async function press(name: string) {
  const button = await screen.findByRole("button", { name });
  await waitFor(() => expect(button).toBeEnabled());
  await userEvent.click(button);
}
async function choose(name: string, action: string) {
  await press(`更多操作：${name}`);
  await userEvent.click(await screen.findByRole("menuitem", { name: action }));
}
async function type(field: HTMLElement, text: string) {
  await userEvent.clear(field);
  await userEvent.type(field, text);
}
const nameField = () => screen.getByRole("textbox", { name: "名字" });
const wifiName = () => screen.getByRole("textbox", { name: "Wi-Fi 名称" });
// The paired screens' rows: the name, what is said of the screen, warnings.
const rows = () =>
  within(screen.getByRole("region", { name: "已配对的屏" }))
    .getAllByRole("button", { name: /^更多操作/ })
    .map((menu) => Array.from(menu.parentElement!.parentElement!.children, (part) => part.textContent));

describe("a screen", () => {
  it("is paired, with its token shown once and kept from VNAS", async () => {
    const { screens } = open();
    expect(await screen.findByText("还没有配对的墨水屏")).toBeVisible();
    await press("添加墨水屏");
    await type(nameField(), "客厅");
    await press("添加");

    const token = await screen.findByRole("textbox", { name: "设备令牌" });
    expect(token).toHaveValue("TOKENTOKENTOKENTOKENTOKENTOKENTOKENTOKENTOKEN");
    expect(screen.getByText(/关掉这个窗口后再也看不到它/)).toBeVisible();
    expect(screen.getByRole("button", { name: "复制令牌" })).toBeVisible();
    expect(token.closest("[data-vnas-private]")).toHaveAttribute("data-vnas-private", "墨水屏的设备令牌");
    // Nor does a picture of the page show it: VNAS's look, a feedback report.
    expect(token).toHaveAttribute("data-picture-blank");
    await press("已经写好了");
    expect(screen.queryByRole("textbox", { name: "设备令牌" })).toBeNull();
    await waitFor(() => expect(rows()).toEqual([["客厅还没来过", ""]]));
    expect(screens.map((item) => item.name)).toEqual(["客厅"]);
  });

  it("needs a name no other has", async () => {
    open(einkScreen("客厅"));
    await press("添加墨水屏");
    await type(nameField(), "客厅");
    await press("添加");
    expect(await screen.findByText("已经有一块屏叫这个名字")).toBeVisible();
  });

  it("shows what it would draw now", async () => {
    open(einkScreen("书房"));
    await choose("书房", "看现在的画面");
    const picture = screen.getByRole("img", { name: "“书房”现在的画面" });
    expect(picture).toHaveAttribute("src", `/api/v1/eink/screens/scr_%E4%B9%A6%E6%88%BF/picture?at=${Date.now()}`);
    fireEvent.error(picture);
    expect(screen.getByText("画面暂时画不出来，稍后再试。")).toBeVisible();
    await press("关闭");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("is renamed, set up and removed", async () => {
    const { screens } = open(einkScreen("客厅"));
    await choose("客厅", "改设置");
    await type(nameField(), "玄关");
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "放什么" }), "玄关（今天、明天要办的）");
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "白天隔多久来问" }), "1 分钟（一直插着电的屏）");
    await press("保存");
    await waitFor(() => expect(rows()).toEqual([["玄关放玄关 · 还没来过 · 白天每 1 分钟来问", ""]]));
    expect(screens).toEqual([{ ...einkScreen("客厅"), name: "玄关", role: "door", pollMinutes: 1 }]);

    await choose("玄关", "移除");
    expect(screens).toHaveLength(1);
    await press("移除");
    expect(await screen.findByText("还没有配对的墨水屏")).toBeVisible();
    expect(screens).toEqual([]);
  });

  it("keeps what another administrator changed when only the interval is edited", async () => {
    const { screens } = open(einkScreen("客厅"));
    await choose("客厅", "改设置");
    expect(screen.getByRole("button", { name: "保存" })).toBeDisabled();
    Object.assign(screens[0], { name: "书房", role: "baby" });
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "白天隔多久来问" }), "5");
    await press("保存");
    await waitFor(() => expect(rows()).toEqual([["书房放宝宝 · 还没来过 · 白天每 5 分钟来问", ""]]));
  });

  const at = (day: number, hours: number, minutes = 0) => new Date(2026, 9, day, hours, minutes).toISOString();

  it.each<{ says: string; warns: string; fields: Partial<EinkScreen> }>([
    {
      says: "2 小时前来过 · 说好今天 11:00 再来 · 电量 8% · 固件 0.2.5-s3 · 上次失败：wifi · 最近醒来：0715k-wifi-11",
      warns: "该来没来该充电了",
      fields: {
        seenAt: at(12, 10),
        nextAt: at(12, 11),
        report: { battery: 8, firmware: "0.2.5-s3", fail: "wifi", history: "0715k-wifi-11" },
      },
    },
    {
      // At night a screen is told to come back in the morning.
      says: "40 分钟前来过 · 说好明天 07:00 再来 · 白天每 5 分钟来问 · 电量 60%（充电中）",
      warns: "",
      fields: {
        pollMinutes: 5,
        seenAt: at(12, 11, 20),
        nextAt: at(13, 7),
        report: { battery: 60, charging: true },
      },
    },
    {
      says: "2月1日来过 · 说好2月1日 08:00 再来",
      warns: "超过 90 天没来，请移除后重新添加",
      fields: {
        createdAt: "2026-01-01T00:00:00Z",
        seenAt: new Date(2026, 1, 1, 7).toISOString(),
        nextAt: new Date(2026, 1, 1, 8).toISOString(),
      },
    },
  ])("says: $says, and warns: $warns", async ({ says, warns, fields }) => {
    open(einkScreen("客厅", fields));
    await screen.findByText("客厅");
    expect(rows()).toEqual([[`客厅${says}`, warns]]);
  });

  it("is reported late on a page left open, ten minutes after it should have come", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    open(einkScreen("客厅", { seenAt: at(12, 11, 35), nextAt: new Date(2026, 9, 12, 11, 50, 30).toISOString() }));
    expect(await screen.findByText(/来过/)).toBeVisible();
    expect(screen.queryByText("该来没来")).toBeNull();
    // The list is asked again meanwhile and answers just the same.
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(screen.getByText("该来没来")).toBeVisible();
  });
});

describe("visitor mode", () => {
  it("shows the guests' Wi-Fi once it is saved, keeping the password from VNAS", async () => {
    const { visitor } = open(einkScreen("玄关"));
    expect(await screen.findByText(/^还没填/)).toBeVisible();
    expect(screen.getByRole("button", { name: "打开访客模式" })).toBeDisabled();
    await press("填写");
    await type(wifiName(), "家里的访客网络");
    const password = screen.getByLabelText("密码");
    expect(password.closest("[data-vnas-private]")).toHaveAttribute("data-vnas-private", "访客 Wi-Fi 的密码");
    expect(password).toHaveAttribute("data-picture-blank");
    expect(screen.getByRole("button", { name: "保存" })).toBeDisabled();
    await type(password, "fixture-password");
    await press("保存");
    expect(await screen.findByText("家里的访客网络 · 有密码")).toBeVisible();
    expect(visitor.password).toBe("fixture-password");

    await press("打开访客模式");
    expect(await screen.findByText("开着：所有屏显示访客 Wi-Fi 的二维码，16:00 自动换回")).toBeVisible();
    expect(visitor.state.until).toBe(new Date(2026, 9, 12, 16).toISOString());

    // Renaming the network keeps the saved password.
    await press("修改");
    await type(wifiName(), "访客");
    await press("保存");
    expect(await screen.findByText("访客 · 有密码")).toBeVisible();
    expect(visitor.password).toBe("fixture-password");

    await press("现在关掉");
    expect(await screen.findByRole("button", { name: "打开访客模式" })).toBeEnabled();
    expect(visitor.state.until).toBeUndefined();
  });

  it("says what a guests' Wi-Fi may be when it is refused", async () => {
    open();
    await press("填写");
    await type(wifiName(), "访客");
    await type(screen.getByLabelText("密码"), "short");
    await press("保存");
    expect(
      await screen.findByText("Wi-Fi 名称最多 32 字节（约 10 个汉字），密码要 8–63 个英文字母、数字或符号"),
    ).toBeVisible();
  });
});

it("says when this NAS serves no screens", async () => {
  // Without the family service the e-ink routes are not registered at all,
  // so the 404 is outside the contract and the answer is untyped.
  server.use(
    http.get("/api/v1/eink/screens", ({ response }) =>
      response.untyped(HttpResponse.json(apiError("not_found"), { status: 404 })),
    ),
  );
  render(<EinkSection />);
  expect(await screen.findByText("这台 NAS 还没有墨水屏功能")).toBeVisible();
});
