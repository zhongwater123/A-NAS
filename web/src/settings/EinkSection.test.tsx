import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import { formatClock } from "../lib/time";
import { session } from "../test/fixtures";
import { einkHandlers, einkScreen } from "../test/handlers/eink";
import { apiError, http, server } from "../test/server";
import { EinkSection } from "./EinkSection";

function serve(initial = einkHandlers().screens) {
  const eink = einkHandlers(initial);
  server.use(...eink.handlers);
  return eink.screens;
}

describe("Settings → 墨水屏", () => {
  beforeEach(() => setSession(session()));
  afterEach(() => setSession());

  it("pairs a screen and shows its token once", async () => {
    const screens = serve([]);
    const user = userEvent.setup();
    render(<EinkSection />);

    expect(await screen.findByText("还没有配对的墨水屏")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "添加墨水屏" }));
    await user.type(screen.getByRole("textbox", { name: "名字" }), "客厅");
    await user.click(screen.getByRole("button", { name: "添加" }));

    const token = await screen.findByRole("textbox", { name: "设备令牌" });
    expect(token).toHaveValue("TOKENTOKENTOKENTOKENTOKENTOKENTOKENTOKENTOKEN");
    expect(screen.getByText(/关掉这个窗口后再也看不到它/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "复制令牌" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "已经写好了" }));

    expect(screen.queryByRole("textbox", { name: "设备令牌" })).not.toBeInTheDocument();
    expect(await screen.findByText("客厅")).toBeInTheDocument();
    expect(screen.getByText("还没来过")).toBeInTheDocument();
    expect(screens.map((item) => item.name)).toEqual(["客厅"]);
  });

  it("shows what a screen would show now, and keeps its token from VNAS", async () => {
    serve([einkScreen("书房", { role: "baby" })]);
    const user = userEvent.setup();
    render(<EinkSection />);

    expect(await screen.findByText(/放宝宝/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "更多操作：书房" }));
    await user.click(await screen.findByRole("menuitem", { name: "看现在的画面" }));
    const picture = screen.getByRole("img", { name: "“书房”现在的画面" });
    expect(picture.getAttribute("src")).toMatch(/^\/api\/v1\/eink\/screens\/scr_%E4%B9%A6%E6%88%BF\/picture\?at=\d+$/);
    fireEvent.error(picture);
    expect(screen.getByText("画面暂时画不出来，稍后再试。")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "关闭" }));
    expect(screen.queryByRole("img")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "添加墨水屏" }));
    await user.type(screen.getByRole("textbox", { name: "名字" }), "客厅");
    await user.click(screen.getByRole("button", { name: "添加" }));
    const token = await screen.findByRole("textbox", { name: "设备令牌" });
    expect(token.closest("[data-vnas-private]")).toHaveAttribute("data-vnas-private", "墨水屏的设备令牌");
    // Nor does a picture of the page show it: VNAS's look, a feedback report.
    expect(token).toHaveAttribute("data-picture-blank");
  });

  it("turns visitor mode on once the guests' Wi-Fi is saved, keeping the password from VNAS", async () => {
    const eink = einkHandlers([einkScreen("玄关", { role: "door" })]);
    server.use(...eink.handlers);
    const user = userEvent.setup();
    render(<EinkSection />);

    expect(await screen.findByText(/还没填/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "打开访客模式" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "填写" }));
    await user.type(screen.getByRole("textbox", { name: "Wi-Fi 名称" }), "家里的访客网络");
    const password = screen.getByLabelText("密码");
    expect(password.closest("[data-vnas-private]")).toHaveAttribute("data-vnas-private", "访客 Wi-Fi 的密码");
    expect(password).toHaveAttribute("data-picture-blank");
    expect(screen.getByRole("button", { name: "保存" })).toBeDisabled();
    await user.type(password, "fixture-password");
    await user.click(screen.getByRole("button", { name: "保存" }));

    expect(await screen.findByText("家里的访客网络 · 有密码")).toBeInTheDocument();
    expect(eink.visitor.password).toBe("fixture-password");
    await user.click(screen.getByRole("button", { name: "打开访客模式" }));
    expect(await screen.findByText(/开着：所有屏显示访客 Wi-Fi 的二维码/)).toBeInTheDocument();
    expect(eink.visitor.state.until).toBeDefined();
    expect(
      screen.getByText(new RegExp(`^开着：.*，${formatClock(eink.visitor.state.until ?? "")} 自动换回$`)),
    ).toBeInTheDocument();

    // Renaming the network keeps the saved password.
    await user.click(screen.getByRole("button", { name: "修改" }));
    const name = screen.getByRole("textbox", { name: "Wi-Fi 名称" });
    await user.clear(name);
    await user.type(name, "访客");
    await user.click(screen.getByRole("button", { name: "保存" }));
    expect(await screen.findByText("访客 · 有密码")).toBeInTheDocument();
    expect(eink.visitor.password).toBe("fixture-password");

    await user.click(screen.getByRole("button", { name: "现在关掉" }));
    expect(await screen.findByRole("button", { name: "打开访客模式" })).toBeEnabled();
    expect(eink.visitor.state.until).toBeUndefined();
  });

  it("says what a guests' Wi-Fi may be when it is refused", async () => {
    const eink = einkHandlers([]);
    server.use(...eink.handlers);
    server.use(
      http.put("/api/v1/eink/screens/visitor", ({ response }) =>
        response(422).json(apiError("validation_failed", "invalid Wi-Fi")),
      ),
    );
    const user = userEvent.setup();
    render(<EinkSection />);
    await user.click(await screen.findByRole("button", { name: "填写" }));
    await user.type(screen.getByRole("textbox", { name: "Wi-Fi 名称" }), "访客");
    await user.type(screen.getByLabelText("密码"), "short");
    await user.click(screen.getByRole("button", { name: "保存" }));
    expect(await screen.findByText(/名称最多 32 字节/)).toHaveTextContent("密码要 8–63 个英文字母、数字或符号");
  });

  it("says when a name is taken", async () => {
    serve([einkScreen("客厅")]);
    const user = userEvent.setup();
    render(<EinkSection />);

    await screen.findByText("客厅");
    await user.click(screen.getByRole("button", { name: "添加墨水屏" }));
    await user.type(screen.getByRole("textbox", { name: "名字" }), "客厅");
    await user.click(screen.getByRole("button", { name: "添加" }));
    expect(await screen.findByText("已经有一块屏叫这个名字")).toBeInTheDocument();
  });

  it("shows what a screen last said, when it is overdue and when to charge it", async () => {
    const asked = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    const due = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    serve([
      einkScreen("客厅", {
        seenAt: asked,
        nextAt: due,
        report: {
          battery: 8,
          firmware: "0.2.5-s3",
          fail: "wifi",
          history: "0715k-wifi-11",
        },
      }),
    ]);
    render(<EinkSection />);

    const row = (await screen.findByText("客厅")).closest("[class]") as HTMLElement;
    await waitFor(() => expect(screen.getByText(/电量 8%/)).toBeInTheDocument());
    expect(screen.getByText(/固件 0.2.5-s3/)).toBeInTheDocument();
    expect(screen.getByText(/最近醒来：0715k-wifi-11/)).toBeInTheDocument();
    expect(within(row.parentElement ?? row).getByText("该来没来")).toBeInTheDocument();
    expect(screen.getByText("该充电了")).toBeInTheDocument();
  });

  it("warns on a page left open once a quiet screen is ten minutes late", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      vi.setSystemTime(new Date(2026, 11, 3, 10, 0));
      serve([
        einkScreen("客厅", {
          seenAt: new Date(2026, 11, 3, 9, 35).toISOString(),
          nextAt: new Date(2026, 11, 3, 9, 50, 30).toISOString(),
        }),
      ]);
      render(<EinkSection />);
      expect(await screen.findByText(/来过/)).toBeInTheDocument();
      expect(screen.queryByText("该来没来")).not.toBeInTheDocument();

      // The list is asked again meanwhile and answers just the same.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(screen.getByText("该来没来")).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("says when a screen was told to come back, the next morning after a night", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      vi.setSystemTime(new Date(2026, 11, 3, 22, 30));
      serve([
        einkScreen("客厅", {
          pollMinutes: 5,
          seenAt: new Date(2026, 11, 3, 21, 50).toISOString(),
          nextAt: new Date(2026, 11, 4, 7, 0).toISOString(),
        }),
      ]);
      render(<EinkSection />);
      expect(await screen.findByText(/说好明天 07:00 再来/)).toBeInTheDocument();
      expect(screen.getByText(/白天每 5 分钟来问/)).toBeInTheDocument();
      expect(screen.queryByText("该来没来")).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("says when a screen stayed away so long it must be added again", async () => {
    serve([
      einkScreen("书房", {
        createdAt: "2026-01-01T00:00:00Z",
        seenAt: "2026-02-01T00:00:00Z",
      }),
    ]);
    render(<EinkSection />);
    expect(await screen.findByText("超过 90 天没来，请移除后重新添加")).toBeInTheDocument();
    expect(screen.queryByText("该来没来")).not.toBeInTheDocument();
  });

  it("renames a screen, sets what it shows and how often it asks, and removes it", async () => {
    const screens = serve([einkScreen("客厅")]);
    const user = userEvent.setup();
    render(<EinkSection />);

    await user.click(await screen.findByRole("button", { name: "更多操作：客厅" }));
    await user.click(await screen.findByRole("menuitem", { name: "改设置" }));
    const name = screen.getByRole("textbox", { name: "名字" });
    await user.clear(name);
    await user.type(name, "玄关");
    await user.selectOptions(screen.getByRole("combobox", { name: "放什么" }), "玄关（今天、明天要办的）");
    await user.selectOptions(screen.getByRole("combobox", { name: "白天隔多久来问" }), "1 分钟（一直插着电的屏）");
    await user.click(screen.getByRole("button", { name: "保存" }));
    expect(await screen.findByText("玄关")).toBeInTheDocument();
    expect(await screen.findByText(/放玄关 · 还没来过 · 白天每 1 分钟来问/)).toBeInTheDocument();
    expect(screens[0]).toMatchObject({ role: "door", pollMinutes: 1 });

    await user.click(screen.getByRole("button", { name: "更多操作：玄关" }));
    await user.click(await screen.findByRole("menuitem", { name: "移除" }));
    await user.click(screen.getByRole("button", { name: "移除" }));
    expect(await screen.findByText("还没有配对的墨水屏")).toBeInTheDocument();
    expect(screens).toEqual([]);
  });

  it("keeps another administrator's changes when only the interval is edited", async () => {
    const screens = serve([einkScreen("客厅")]);
    const user = userEvent.setup();
    render(<EinkSection />);
    await user.click(await screen.findByRole("button", { name: "更多操作：客厅" }));
    await user.click(await screen.findByRole("menuitem", { name: "改设置" }));
    const save = screen.getByRole("button", { name: "保存" });
    expect(save).toBeDisabled();

    Object.assign(screens[0], { name: "书房", role: "baby" });
    await user.selectOptions(screen.getByRole("combobox", { name: "白天隔多久来问" }), "5");
    await user.click(save);
    expect(await screen.findByText("书房")).toBeInTheDocument();
    expect(await screen.findByText(/放宝宝 · 还没来过 · 白天每 5 分钟来问/)).toBeInTheDocument();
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

    expect(await screen.findByText("这台 NAS 还没有墨水屏功能")).toBeInTheDocument();
    expect(screen.queryByText("这块屏已经移除了")).not.toBeInTheDocument();
  });
});
