import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import { setCompanionMode } from "../companion/quiet";
import type { HostState } from "../desktop/api";
import { reloadSystemUpdate, resetSystemUpdate } from "../systemupdate/status";
import { deferred } from "../test/deferred";
import { healthyState, session } from "../test/fixtures";
import { terminalHandlers } from "../test/handlers/settings";
import { nextVersion, systemUpdateStatus } from "../test/handlers/systemupdate";
import { alice } from "../test/handlers/users";
import { apiError, http, server } from "../test/server";
import { currentSection, openSection, openSettings, press, sections, serveSettings } from "../test/settingsWindow";
import type { SessionStatus } from "./terminal";

const xterm = vi.hoisted(() => ({ mounts: 0, onStatus: undefined as ((status: SessionStatus) => void) | undefined }));

// The shell counts in a layout effect, which runs in the commit that puts it
// in the page: Settings renders it after a request, outside act, where a
// passive effect may still be pending when findBy sees the element.
vi.mock("./XtermSession", async () => {
  const { useEffectEvent, useLayoutEffect } = await import("react");
  return {
    default: function MockXtermSession({ onStatus }: { onStatus: (status: SessionStatus) => void }) {
      const mounted = useEffectEvent(() => {
        xterm.mounts += 1;
        xterm.onStatus = onStatus;
        onStatus({ state: "connected" });
      });
      useLayoutEffect(() => mounted(), []);
      return <div data-testid="xterm-session" />;
    },
  };
});

const member = session(alice);
const unavailable = () => apiError("state_unavailable", "host state is unavailable");

beforeEach(() => {
  localStorage.clear();
  xterm.mounts = 0;
});
afterEach(() => {
  setSession();
  resetSystemUpdate();
});

describe("the sections", () => {
  // The first button of the navigation is the account.
  const names = () =>
    sections()
      .getAllByRole("button")
      .slice(1)
      .map((button) => button.textContent!);

  it("all open for an administrator", async () => {
    // What the sections read is not answered: their headings are there before.
    server.use(http.untyped.get("*", () => new Promise<Response>(() => {})));
    serveSettings();
    openSettings();
    expect(names().join(" ")).toBe(
      "概览 存储 网络 系统更新 任务管理器 用户与权限 个性化 网页搜索 墨水屏 VNAS 日志 终端",
    );
    for (const name of names()) {
      await openSection(name);
      expect(currentSection()).toHaveTextContent(name);
      expect(await screen.findByRole("heading", { name, level: 2 })).toBeVisible();
    }
    // A narrow window shows the list or the section, each with a way to the other.
    const shell = document.querySelector("[data-pane]");
    await userEvent.click(screen.getByLabelText("返回设置列表"));
    expect(shell).toHaveAttribute("data-pane", "sections");
    await openSection("终端");
    expect(shell).toHaveAttribute("data-pane", "page");
  });

  it("are few for a member, who is shown 概览 for one of the others", async () => {
    serveSettings();
    openSettings("users", member);
    expect(await screen.findByText("anas-fake")).toBeVisible();
    expect(currentSection()).toHaveTextContent("概览");
    expect(names()).toEqual(["概览", "存储", "任务管理器", "日志"]);
  });

  it("show the row a search or the desktop asks for", async () => {
    // jsdom does not scroll.
    const scrollBy = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollBy", { configurable: true, value: scrollBy });
    try {
      serveSettings();
      const settings = openSettings();
      await userEvent.type(screen.getByRole("combobox", { name: "搜索设置" }), "改名");
      await press(/昵称/, "option");
      expect(currentSection()).toHaveAccessibleName("我的账号");
      await waitFor(() => expect(screen.getByRole("button", { name: /^昵称/ })).toHaveAttribute("data-found"));

      await openSection("概览");
      const health = await screen.findByRole("region", { name: "设备状态" });
      expect(health).not.toHaveAttribute("data-found");
      const intent = { anchor: "health" };
      const onIntentHandled = vi.fn();
      settings.show({ intent, onIntentHandled });
      await waitFor(() => expect(health).toHaveAttribute("data-found"));
      expect(scrollBy).toHaveBeenCalledTimes(2);
      expect(onIntentHandled).toHaveBeenCalledExactlyOnceWith(intent);
    } finally {
      Reflect.deleteProperty(HTMLElement.prototype, "scrollBy");
    }
  });
});

describe("概览", () => {
  const withSystem = (system: Partial<HostState["system"]>) => ({
    hostState: { ...healthyState, system: { ...healthyState.system, ...system } },
  });

  it("waits for the device's state, and offers another try after a failed first read", async () => {
    const first = deferred();
    serveSettings();
    server.use(
      http.get("/api/v1/host-state", async ({ response }) => {
        await first.promise;
        return response(503).json(unavailable());
      }),
    );
    openSettings();
    expect(await screen.findByText("正在读取设备状态…")).toBeVisible();
    first.resolve();
    expect(await screen.findByText("暂时无法读取设备状态")).toBeVisible();
    server.use(http.get("/api/v1/host-state", ({ response }) => response(200).json(healthyState)));
    await press("重新连接");
    expect(await screen.findByText("anas-fake")).toBeVisible();
  });

  it("keeps the last state when a refresh fails", async () => {
    serveSettings();
    openSettings();
    expect(await screen.findByText("anas-fake")).toBeVisible();
    server.use(http.get("/api/v1/host-state", ({ response }) => response(503).json(unavailable())));
    await press("刷新设备状态");
    expect(await screen.findByText("连接中断，正在显示上次成功读取的数据")).toBeVisible();
    expect(screen.getByText("anas-fake")).toBeVisible();
  });

  it("says why the system is rated as it is, and leads to storage", async () => {
    const diskId = "disk:fake-data-01";
    serveSettings(
      withSystem({
        health: "critical",
        healthFindings: [
          { code: "volume_read_only", severity: "critical", diskId },
          { code: "disk_hot", severity: "warning", diskId, value: 57 },
        ],
      }),
    );
    openSettings();
    expect(await screen.findByText("严重故障")).toBeVisible();
    const findings = within(screen.getByRole("region", { name: "需要处理" }));
    expect(findings.getByText("2 项")).toBeVisible();
    expect(findings.getByText("数据卷变成了只读")).toBeVisible();
    expect(findings.getByText("A-NAS Fake HDD 温度 57 °C，偏高")).toBeVisible();
    await press("在存储中查看磁盘与数据卷");
    expect(currentSection()).toHaveTextContent("存储");
  });

  it.each([
    { storage: { totalBytes: 100 * 1024 ** 3, availableBytes: 25 * 1024 ** 3 }, says: "可用 25.0 GiB，共 100 GiB" },
    { storage: undefined, says: "暂时无法读取" },
  ])("lists nothing to handle on a healthy device, whose system disk is: $says", async ({ storage, says }) => {
    serveSettings(withSystem({ storage }));
    openSettings();
    expect(await screen.findByText("运行正常")).toBeVisible();
    expect(screen.queryByRole("region", { name: "需要处理" })).toBeNull();
    const about = within(screen.getByRole("region", { name: "关于本机" }));
    expect(about.getByText(says)).toBeVisible();
  });

  it("lists a new version while it is known, as the sidebar does, and leads there", async () => {
    const status = systemUpdateStatus({ phase: "ready", candidate: nextVersion });
    serveSettings({ systemUpdate: { status } });
    openSettings();
    const offer = /有新版本 1\.0\.1-rc\.6 开发版 4e842653/;
    const link = sections().getByRole("button", { name: /系统更新/ });
    expect(await screen.findByRole("button", { name: offer })).toBeVisible();
    expect(within(link).getByText("有新版本")).toBeInTheDocument();
    server.use(http.get("/api/v1/system/update", ({ response }) => response(503).json(apiError("update_unavailable"))));
    act(reloadSystemUpdate);
    await waitFor(() => expect(screen.queryByRole("button", { name: offer })).toBeNull());
    expect(within(link).queryByText("有新版本")).toBeNull();
    server.use(http.get("/api/v1/system/update", ({ response }) => response(200).json(status)));
    act(reloadSystemUpdate);
    await press(offer);
    expect(await screen.findByRole("heading", { name: "1.0.1-rc.6 开发版 4e842653 可以安装" })).toBeVisible();
  });

  it("credits the desktop companion's makers and licence, and sets how it is on this device", async () => {
    serveSettings();
    openSettings("overview", member);
    expect(await screen.findByText("anas-fake")).toBeVisible();
    const credit = screen.getByText("桌面伙伴").closest("p");
    for (const part of ["大肥鱼", "@上善无形", "@ZipZipPipe", "CC BY-NC-SA 4.0", "github.com/PC2005-cloud/dsh-pet"])
      expect(credit).toHaveTextContent(part);
    expect(screen.getByRole("radio", { name: "正常" })).toBeChecked();
    try {
      await press("安静", "radio");
      expect(screen.getByRole("radio", { name: "安静" })).toBeChecked();
      await press("隐藏", "radio");
      expect(localStorage.getItem("a-nas.companion.mode")).toBe("hidden");
    } finally {
      act(() => setCompanionMode("normal"));
    }
  });
});

describe("the terminal", () => {
  function open(enabled = true, internet = false) {
    serveSettings();
    server.use(...terminalHandlers(enabled, internet).handlers);
    return openSettings("terminal");
  }
  const shell = () => screen.findByTestId("xterm-session");

  // That minimizing the window keeps the shell too is the desktop's test.
  it("keeps its shell while another section is shown, until Settings closes", async () => {
    const settings = open();
    expect(await shell()).toBeVisible();
    expect(screen.getByText("已连接")).toBeVisible();
    const running = () => sections().queryByTitle("Shell 正在运行");
    expect(running()).toBeNull();
    await openSection("概览");
    expect(await shell()).not.toBeVisible();
    // The navigation marks the shell that runs out of sight.
    expect(running()).toBeInTheDocument();
    await openSection("终端");
    expect(await shell()).toBeVisible();
    expect(xterm.mounts).toBe(1);

    settings.show({ open: false });
    expect(screen.queryByTestId("xterm-session")).toBeNull();
    settings.show({ open: true });
    expect(await shell()).toBeVisible();
    expect(xterm.mounts).toBe(2);
  });

  it("offers a new session after the shell exits", async () => {
    open();
    await shell();
    act(() => xterm.onStatus?.({ state: "ended", exitCode: 0 }));
    expect(screen.getByText("已结束")).toBeVisible();
    const notice = screen.getByText("Shell 已退出（代码 0）").parentElement!;
    await userEvent.click(within(notice).getByRole("button", { name: "新建会话" }));
    expect(notice).not.toBeInTheDocument();
    expect(xterm.mounts).toBe(2);
  });

  it("explains how the device's root turns it on, and checks again", async () => {
    open(false);
    expect(await screen.findByRole("heading", { name: "终端尚未开启" })).toBeVisible();
    expect(screen.getByLabelText("开启终端的命令")).toHaveTextContent("ANAS_TERMINAL=enabled");
    server.use(http.get("/api/v1/terminal", () => HttpResponse.error()));
    await press("重新检查");
    expect(await screen.findByText(/^无法读取终端状态/)).toBeVisible();
    expect(xterm.mounts).toBe(0);
    server.use(...terminalHandlers(true).handlers);
    await press("重试");
    expect(await shell()).toBeVisible();
  });

  it("opens only on the LAN or the device's screen, not from the internet", async () => {
    open(true, true);
    expect(await screen.findByRole("heading", { name: "外网访问时不能使用终端" })).toBeVisible();
    expect(xterm.mounts).toBe(0);
  });
});
