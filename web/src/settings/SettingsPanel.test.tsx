import { act, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { onSessionEnded, setSession } from "../api/client";
import type { ActivityPage, Disk, FileEntry, Session, Space, Volume } from "../api.generated";
import { companionMode, setCompanionMode } from "../companion/quiet";
import { useHostState } from "../desktop/useHostState";
import { reloadSystemUpdate, resetSystemUpdate } from "../systemupdate/status";
import { deferred } from "../test/deferred";
import { healthyState, session as signIn } from "../test/fixtures";
import { type SettingsOptions, settingsHandlers, terminalHandlers } from "../test/handlers/settings";
import { disk, storagePlan, volume } from "../test/handlers/storage";
import { nextVersion, systemUpdateStatus } from "../test/handlers/systemupdate";
import { accountHandlers, alice, membersHandlers } from "../test/handlers/users";
import { stubPictures } from "../test/pictures";
import { apiError, http, pathOf, server } from "../test/server";
import { SettingsPanel, type SettingsSection } from "./SettingsPanel";
import { useStoragePlan } from "./storagePlan";
import { useStoragePlanSlot } from "./storagePlanSlot";
import type { SessionStatus } from "./terminal";

const xterm = vi.hoisted(() => ({ mounts: 0, onStatus: undefined as ((status: SessionStatus) => void) | undefined }));

// The cropper needs layout jsdom lacks; this one reports a fixed square.
vi.mock("react-easy-crop", async () => {
  const { useEffect, useEffectEvent } = await import("react");
  return {
    default: function MockCropper({
      image,
      onCropComplete,
    }: {
      image: string;
      onCropComplete: (area: unknown, pixels: unknown) => void;
    }) {
      const complete = useEffectEvent(onCropComplete);
      useEffect(() => {
        complete({ x: 10, y: 0, width: 80, height: 100 }, { x: 40, y: 0, width: 320, height: 320 });
      }, [image]);
      return <div data-testid="cropper" data-image={image} />;
    },
  };
});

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

const owner = signIn();
const member = signIn(alice);

// Settings as the desktop shows it (Desktop.tsx): the desktop holds the
// section, the host state and any storage plan, which outlive the window,
// and App takes an account its owner changed into the session. open shows
// the window or leaves it closed.
function Settings({
  signedIn,
  open = true,
  intent,
  onIntentHandled,
}: {
  signedIn: Session;
  open?: boolean;
  intent?: { anchor: string };
  onIntentHandled?: (handled: { anchor: string }) => void;
}) {
  const [current, setCurrent] = useState(signedIn);
  const host = useHostState(true);
  const [section, setSection] = useState<SettingsSection>("overview");
  const storagePlan = useStoragePlanSlot();
  if (!open) return null;
  return (
    <SettingsPanel
      session={current}
      host={host}
      section={section}
      onSectionChange={setSection}
      intent={intent}
      onIntentHandled={onIntentHandled}
      storagePlan={storagePlan}
      onUserChange={(user) => setCurrent((value) => ({ ...value, user }))}
      onLogout={() => undefined}
    />
  );
}

// renderSettings opens Settings on 概览, as the desktop first does; close and
// reopen close the window and open it again.
// spreadMirror is a mirror of three data disks whose files are spread as given.
const spreadMirrorDisks = ["disk:data", "disk:data-2", "disk:data-3"].map((id) =>
  disk(id, { role: "data", inUse: true, eligibleForDataVolume: false, ineligibleReasons: ["data_volume"] }),
);
function spreadMirror(spread: Volume["spread"]): Volume {
  return volume({ diskIds: ["disk:data", "disk:data-2", "disk:data-3"], layout: "mirror", spread });
}

function renderSettings(signedIn: Session = owner) {
  setSession(signedIn);
  const view = render(<Settings signedIn={signedIn} />);
  return {
    close: () => view.rerender(<Settings signedIn={signedIn} open={false} />),
    reopen: () => view.rerender(<Settings signedIn={signedIn} />),
  };
}

// serve answers what Settings reads and the storage section; it returns what
// was sent to storage.
function serve(options: SettingsOptions = {}) {
  const settings = settingsHandlers(options);
  server.use(...settings.handlers);
  return settings.sent;
}

// serveActivity answers the activity log with no events and returns the
// queries it was asked.
function serveActivity(scope: ActivityPage["scope"]) {
  const asked: string[] = [];
  server.use(
    http.get("/api/v1/activity", ({ request, response }) => {
      asked.push(pathOf(request));
      return response(200).json({ items: [], scope });
    }),
  );
  return asked;
}

const sections = () => screen.getByRole("navigation", { name: "设置分区" });

// openSection opens a section from Settings' navigation.
async function openSection(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.click(within(sections()).getByRole("button", { name }));
}

const unavailable = () => apiError("state_unavailable", "host state is unavailable");

// degradedMirror is a mirror that runs without one of its disks, beside a
// disk large enough to replace it and one that is too small.
function degradedMirror(): SettingsOptions {
  const disks = [
    disk("disk:data", {
      model: "ST500DM002-1BD142",
      capacityBytes: 500_107_862_016,
      role: "data",
      inUse: true,
      filesystems: ["btrfs"],
      eligibleForDataVolume: false,
      ineligibleReasons: ["data_volume", "in_use"],
    }),
    disk("disk:large", { model: "WDC WD10EZEX", capacityBytes: 1_000_204_886_016 }),
    disk("disk:small", { model: "Small SSD", capacityBytes: 256_060_514_304, rotational: false }),
  ];
  return {
    hostState: { ...healthyState, disks },
    volumes: [
      volume({
        diskIds: ["disk:data"],
        layout: "mirror",
        state: "degraded",
        capacityBytes: 480 * 1024 ** 3,
        availableBytes: 280 * 1024 ** 3,
        missingDisks: [{ id: "disk:gone", model: "ST500DM002-1BD142", capacityBytes: 500_107_862_016 }],
      }),
    ],
  };
}

beforeEach(() => {
  localStorage.clear();
  xterm.mounts = 0;
  xterm.onStatus = undefined;
});

afterEach(() => {
  setSession();
  resetSystemUpdate();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// Moved from the desktop's tests, where Settings opened from its icon.
describe("Settings host state", () => {
  it("shows a loading state while the first host observation is pending", async () => {
    let answer = () => {};
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    serve();
    server.use(
      http.get("/api/v1/host-state", async ({ response }) => {
        await answered;
        return response(200).json(healthyState);
      }),
    );
    renderSettings();
    expect(await screen.findByText("正在读取设备状态…")).toBeTruthy();
    await act(async () => answer());
    expect(await screen.findByText("anas-fake")).toBeTruthy();
  });

  it("keeps the last successful state when refresh loses connection", async () => {
    let reads = 0;
    serve();
    server.use(
      http.get("/api/v1/host-state", ({ response }) => {
        reads += 1;
        return reads === 1 ? response(200).json(healthyState) : response(503).json(unavailable());
      }),
    );
    const user = userEvent.setup();
    renderSettings();
    expect(await screen.findByText("anas-fake")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "刷新设备状态" }));

    expect(await screen.findByText("连接中断，正在显示上次成功读取的数据")).toBeTruthy();
    expect(screen.getByText("anas-fake")).toBeTruthy();
  });

  it("brings the row the desktop asks for into view, though its section shows already", async () => {
    // jsdom does not scroll.
    const scrollBy = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollBy", { configurable: true, value: scrollBy });
    try {
      serve();
      setSession(owner);
      const handled: unknown[] = [];
      const health = { anchor: "health" };
      const view = render(<Settings signedIn={owner} />);
      expect(await screen.findByText("anas-fake")).toBeTruthy();
      const row = screen.getByRole("region", { name: "设备状态" });
      expect(row).not.toHaveAttribute("data-found");
      view.rerender(<Settings signedIn={owner} intent={health} onIntentHandled={(taken) => handled.push(taken)} />);
      await waitFor(() => expect(row).toHaveAttribute("data-found"));
      expect(scrollBy).toHaveBeenCalled();
      expect(handled).toEqual([health]);
    } finally {
      Reflect.deleteProperty(HTMLElement.prototype, "scrollBy");
    }
  });

  it("retries after an initial 503 response", async () => {
    let reads = 0;
    serve();
    server.use(
      http.get("/api/v1/host-state", ({ response }) => {
        reads += 1;
        return reads === 1 ? response(503).json(unavailable()) : response(200).json(healthyState);
      }),
    );
    const user = userEvent.setup();
    renderSettings();
    expect(await screen.findByText("暂时无法读取设备状态")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "重新连接" }));
    expect(await screen.findByText("anas-fake")).toBeTruthy();
    expect(reads).toBe(2);
  });
});

describe("Settings storage", () => {
  it("keeps the desktop usable when a blank-disk plan contains legacy null arrays", async () => {
    serve();
    // Servers before the contract sent null for empty lists. The contract no
    // longer allows it, so this answer is untyped.
    const legacy = storagePlan("plan:blank", { expiresAt: "2026-10-07T10:10:00Z" });
    server.use(
      http.post("/api/v1/storage/plans", ({ response }) =>
        response.untyped(
          HttpResponse.json(
            {
              ...legacy,
              actions: null,
              disks: legacy.disks.map((planned) => ({ ...planned, signatures: null })),
            },
            { status: 201 },
          ),
        ),
      ),
    );
    const user = userEvent.setup();
    renderSettings();
    await openSection(user, "存储");
    await user.click(await screen.findByRole("button", { name: "初始化数据卷…" }));
    await user.click(screen.getByRole("button", { name: "生成格式化计划" }));
    expect(await screen.findByRole("heading", { name: "破坏性操作计划" })).toBeTruthy();
    expect(screen.getByText("未检测到文件系统签名")).toBeTruthy();
    expect(sections()).toBeTruthy();
  });

  it("shows an explicit empty disk inventory", async () => {
    serve({ hostState: { ...healthyState, disks: [] } });
    const user = userEvent.setup();
    renderSettings();
    await openSection(user, "存储");

    expect(await screen.findByText("未检测到磁盘")).toBeTruthy();
  });
});

describe("Settings terminal", () => {
  // That the desktop has no terminal icon of its own is the desktop's test
  // (App.test.tsx, "enables photos, trash, the backup center, and one settings entry").
  it("opens the administrator terminal in Settings rather than on the desktop", async () => {
    serve();
    server.use(...terminalHandlers(true).handlers);
    const user = userEvent.setup();
    renderSettings();

    await openSection(user, "终端");
    expect(await screen.findByTestId("xterm-session")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "终端" })).toBeTruthy();
    expect(await screen.findByText("已连接")).toBeTruthy();
    expect(xterm.mounts).toBe(1);
  });

  it("keeps the shell running while another settings section is shown", async () => {
    serve();
    serveActivity("all");
    server.use(...terminalHandlers(true).handlers, ...membersHandlers([owner.user]).handlers);
    const user = userEvent.setup();
    renderSettings();
    await openSection(user, "终端");
    await screen.findByTestId("xterm-session");
    const terminal = () => within(sections()).getByRole("button", { name: "终端" });

    await openSection(user, "日志");
    expect(screen.getByRole("heading", { name: "日志" })).toBeTruthy();
    expect(screen.getByTestId("xterm-session").closest("[hidden]")).toBeTruthy();
    // The navigation marks the shell that runs out of sight.
    expect(within(terminal()).queryByTitle("Shell 正在运行")).toBeTruthy();

    await openSection(user, "终端");
    expect(screen.getByTestId("xterm-session").closest("[hidden]")).toBeNull();
    expect(within(terminal()).queryByTitle("Shell 正在运行")).toBeNull();
    expect(xterm.mounts).toBe(1);
  });

  // Minimizing the window, which keeps the shell, is the desktop's test.
  it("ends the shell when Settings closes and starts a new one when it opens again", async () => {
    serve();
    server.use(...terminalHandlers(true).handlers);
    const user = userEvent.setup();
    const settings = renderSettings();
    await openSection(user, "终端");
    await screen.findByTestId("xterm-session");

    settings.close();
    expect(screen.queryByTestId("xterm-session")).toBeNull();
    // Settings reopens on the terminal with a new shell.
    settings.reopen();
    expect(await screen.findByTestId("xterm-session")).toBeTruthy();
    expect(xterm.mounts).toBe(2);
  });

  it("offers a new session after the shell exits", async () => {
    serve();
    server.use(...terminalHandlers(true).handlers);
    const user = userEvent.setup();
    renderSettings();
    await openSection(user, "终端");
    await screen.findByTestId("xterm-session");

    act(() => xterm.onStatus?.({ state: "ended", exitCode: 0 }));
    // The window's toasts are a status region too.
    const notice = screen.getByText(/Shell 已退出（代码 0）/).closest<HTMLElement>('[role="status"]');
    if (!notice) throw new Error("the notice is not a status region");
    expect(screen.getByText("已结束")).toBeTruthy();

    await user.click(within(notice).getByRole("button", { name: "新建会话" }));
    expect(screen.queryByText("Shell 已退出（代码 0）")).toBeNull();
    expect(xterm.mounts).toBe(2);
  });

  it("explains how the device's root turns the terminal on", async () => {
    serve();
    const terminal = terminalHandlers(false);
    server.use(...terminal.handlers);
    const user = userEvent.setup();
    renderSettings();
    await openSection(user, "终端");

    expect(await screen.findByRole("heading", { name: "终端尚未开启" })).toBeTruthy();
    expect(screen.getByLabelText("开启终端的命令").textContent).toContain("ANAS_TERMINAL=enabled");
    expect(screen.queryByTestId("xterm-session")).toBeNull();
    await user.click(screen.getByRole("button", { name: "重新检查" }));
    await waitFor(() => expect(terminal.sent.checks).toBe(2));
  });

  it("says the terminal opens only on the LAN or the device's screen when reached from the internet", async () => {
    serve();
    server.use(...terminalHandlers(true, true).handlers);
    const user = userEvent.setup();
    renderSettings();
    await openSection(user, "终端");

    expect(await screen.findByRole("heading", { name: "外网访问时不能使用终端" })).toBeTruthy();
    expect(screen.queryByTestId("xterm-session")).toBeNull();
    expect(xterm.mounts).toBe(0);
  });
});

describe("ADR 0008 account safeguards", () => {
  // Opening My account from the account menu is the desktop's test.
  it("lets the signed-in administrator change their own password and rebuild SMB credentials", async () => {
    serve();
    const account = accountHandlers(owner.user);
    server.use(...account.handlers);
    const user = userEvent.setup();
    renderSettings();
    await openSection(user, "我的账号");
    expect(within(sections()).getByRole("button", { name: "我的账号" }).getAttribute("aria-current")).toBe("page");
    await user.click(screen.getByRole("button", { name: /^密码/ }));
    const form = screen.getByRole("form", { name: "修改密码" });
    // A browser that saved the sign-in updates the entry of the account named here.
    // The hidden account field has no role or name to find it by.
    expect(form.querySelector<HTMLInputElement>("input[autocomplete=username]")?.value).toBe(owner.user.username);
    expect(form.getAttribute("autocomplete")).toBeNull();
    await user.type(within(form).getByLabelText("当前密码"), "correct horse battery staple");
    await user.type(within(form).getByLabelText("新密码"), "administrator chosen password");
    await user.type(within(form).getByLabelText("确认新密码"), "administrator chosen password");
    await user.click(within(form).getByRole("button", { name: "保存新密码" }));
    expect(await screen.findByText("密码已更新，SMB 凭据已同步。")).toBeTruthy();
    expect(screen.queryByRole("form", { name: "修改密码" })).toBeNull();
    expect(account.sent.passwords).toEqual([
      { currentPassword: "correct horse battery staple", newPassword: "administrator chosen password" },
    ]);
  });

  it("lets an administrator start read-only viewing with a reason and password", async () => {
    serve();
    const members = membersHandlers([owner.user, alice]);
    server.use(...members.handlers);
    const user = userEvent.setup();
    renderSettings();
    await openSection(user, "用户与权限");
    await user.click(await screen.findByRole("button", { name: "alice 的更多操作" }));
    await user.click(
      within(screen.getByRole("menu", { name: "alice 的更多操作" })).getByRole("menuitem", { name: "查看个人空间…" }),
    );
    const form = screen.getByRole("form", { name: "查看 alice 的个人空间" });
    await user.type(within(form).getByLabelText("查看原因"), "Alice 请求找回文件");
    await user.type(within(form).getByLabelText("你的密码"), "correct horse battery staple");
    await user.click(within(form).getByRole("button", { name: "开始只读查看" }));
    expect(await screen.findByText(/已开启对 alice 个人空间的只读查看/)).toBeTruthy();
    expect(members.sent.viewings).toEqual([
      {
        path: "/api/v1/users/user%3Aalice/viewing",
        body: { password: "correct horse battery staple", reason: "Alice 请求找回文件", scope: "space" },
      },
    ]);
  });

  it("lets an administrator view a member's private photo library as its own grant", async () => {
    serve();
    const members = membersHandlers([owner.user, alice]);
    server.use(...members.handlers);
    const user = userEvent.setup();
    renderSettings();
    await openSection(user, "用户与权限");
    await user.click(await screen.findByRole("button", { name: "alice 的更多操作" }));
    await user.click(
      within(screen.getByRole("menu", { name: "alice 的更多操作" })).getByRole("menuitem", { name: "查看私有图库…" }),
    );
    const form = screen.getByRole("form", { name: "查看 alice 的私有图库" });
    expect(screen.getByText(/查看他人私有图库会写入审计/)).toBeTruthy();
    await user.type(within(form).getByLabelText("查看原因"), "找婚礼照片");
    await user.type(within(form).getByLabelText("你的密码"), "correct horse battery staple");
    await user.click(within(form).getByRole("button", { name: "开始只读查看" }));
    expect(await screen.findByText(/已开启对 alice 私有图库的只读查看，可在相册中选择/)).toBeTruthy();
    expect(members.sent.viewings).toEqual([
      {
        path: "/api/v1/users/user%3Aalice/viewing",
        body: { password: "correct horse battery staple", reason: "找婚礼照片", scope: "library" },
      },
    ]);
  });
});

describe("Settings", () => {
  it("shows members their account, task manager, overview and read-only storage", async () => {
    // Members never list the accounts: /api/v1/users is left unserved, so
    // reading it fails the test.
    serve();
    const user = userEvent.setup();
    renderSettings(member);
    await openSection(user, "存储");
    const enabled = within(sections())
      .getAllByRole("button")
      .filter((button) => !button.hasAttribute("disabled"));
    expect(enabled.map((button) => button.getAttribute("aria-label") ?? button.textContent)).toEqual([
      "我的账号",
      "概览",
      "存储",
      "任务管理器",
      "日志",
    ]);
    expect(await screen.findByRole("heading", { name: "尚未创建数据卷" })).toBeTruthy();
    expect(screen.getByText(/请联系管理员初始化/)).toBeTruthy();
    expect(screen.getByText("A-NAS Fake HDD")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "初始化数据卷…" })).toBeNull();
    expect(screen.queryByRole("region", { name: "初始化数据卷" })).toBeNull();
  });

  it("credits the desktop companion's makers and licence to members on 概览", async () => {
    serve();
    renderSettings(member);
    expect(await screen.findByText("anas-fake")).toBeTruthy();
    const credit = screen.getByText("桌面伙伴").closest("p");
    for (const part of ["大肥鱼", "@上善无形", "@ZipZipPipe", "CC BY-NC-SA 4.0", "github.com/PC2005-cloud/dsh-pet"])
      expect(credit?.textContent).toContain(part);
  });

  it("lets a member set how the companion is on this device", async () => {
    serve();
    const user = userEvent.setup();
    renderSettings(member);
    expect(await screen.findByText("anas-fake")).toBeTruthy();
    const choice = screen.getByRole("radiogroup", { name: "这台设备上的伙伴" });
    const radio = (name: string) => within(choice).getByRole("radio", { name });
    expect(radio("正常").getAttribute("aria-checked")).toBe("true");
    try {
      await user.click(radio("安静"));
      expect(companionMode()).toBe("quiet");
      expect(radio("安静").getAttribute("aria-checked")).toBe("true");
      await user.click(radio("隐藏"));
      expect(localStorage.getItem("a-nas.companion.mode")).toBe("hidden");
    } finally {
      act(() => setCompanionMode("normal"));
    }
  });

  it("opens a member's sign-in records from My account", async () => {
    serve();
    const asked = serveActivity("self");
    const user = userEvent.setup();
    renderSettings(member);
    await openSection(user, "我的账号");
    await user.click(screen.getByRole("button", { name: "登录记录" }));
    expect(within(sections()).getByRole("button", { name: "日志" }).getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("heading", { name: "我的活动" })).toBeTruthy();
    expect(screen.getByRole("radio", { name: "登录" }).getAttribute("aria-checked")).toBe("true");
    await waitFor(() =>
      expect(asked.some((path) => path.startsWith("/api/v1/activity?") && path.includes("category=session"))).toBe(
        true,
      ),
    );
    expect(screen.queryByRole("tab", { name: "系统日志" })).toBeNull();
  });

  it("keeps showing a member who reset their password", async () => {
    serve();
    const user = userEvent.setup();
    renderSettings(signIn(alice, { credentialReset: { actorUsername: "owner", at: "2026-10-14T09:10:00Z" } }));
    await openSection(user, "我的账号");
    expect(screen.getByText("管理员重置过密码")).toBeTruthy();
    expect(screen.getByText(/owner 于 .* 重置了这个账号的密码/)).toBeTruthy();
  });

  it("lets a member change their own password", async () => {
    serve();
    const account = accountHandlers(alice);
    server.use(...account.handlers);
    const user = userEvent.setup();
    renderSettings(member);
    await openSection(user, "我的账号");
    await user.click(screen.getByRole("button", { name: /^密码/ }));
    const form = screen.getByRole("form", { name: "修改密码" });
    await user.type(within(form).getByLabelText("当前密码"), "alice old password");
    await user.type(within(form).getByLabelText("新密码"), "alice new password");
    await user.type(within(form).getByLabelText("确认新密码"), "alice another password");
    await user.click(within(form).getByRole("button", { name: "保存新密码" }));
    expect(within(form).getByText("两次输入的新密码不一致")).toBeTruthy();
    expect(account.sent.passwords).toHaveLength(0);

    await user.clear(within(form).getByLabelText("确认新密码"));
    await user.type(within(form).getByLabelText("确认新密码"), "alice new password");
    await user.click(within(form).getByRole("button", { name: "保存新密码" }));
    expect(await screen.findByText("密码已更新，SMB 凭据已同步。")).toBeTruthy();
    expect(account.sent.passwords).toEqual([
      { currentPassword: "alice old password", newPassword: "alice new password" },
    ]);
  });

  it("keeps a pending storage plan across sections and when settings closes", async () => {
    serve({ plan: storagePlan("plan:pending") });
    const user = userEvent.setup();
    const settings = renderSettings();
    await openSection(user, "存储");
    await user.click(await screen.findByRole("button", { name: "初始化数据卷…" }));
    await user.click(screen.getByRole("button", { name: "生成格式化计划" }));
    await user.type(await screen.findByLabelText(/输入确认短语/), "ERASE");

    await openSection(user, "概览");
    expect(screen.queryByRole("heading", { name: "破坏性操作计划" })).toBeNull();
    settings.close();
    settings.reopen();
    expect(within(sections()).getByRole("button", { name: "概览" }).getAttribute("aria-current")).toBe("page");

    await openSection(user, "存储");
    expect(screen.getByRole("heading", { name: "破坏性操作计划" })).toBeTruthy();
    expect((screen.getByLabelText(/输入确认短语/) as HTMLInputElement).value).toBe("ERASE");
    expect(screen.getByRole("button", { name: "确认计划" }).hasAttribute("disabled")).toBe(true);
    expect(screen.queryByRole("button", { name: "生成格式化计划" })).toBeNull();
  });

  it("says why the system is rated as it is and leads to storage", async () => {
    serve({
      hostState: {
        ...healthyState,
        system: {
          ...healthyState.system,
          health: "critical",
          healthFindings: [
            { code: "volume_read_only", severity: "critical", diskId: "disk:fake-data-01" },
            { code: "disk_hot", severity: "warning", diskId: "disk:fake-data-01", value: 57 },
          ],
        },
      },
    });
    const user = userEvent.setup();
    renderSettings();
    await openSection(user, "概览");
    expect(await screen.findByText("严重故障")).toBeTruthy();
    expect(within(screen.getByRole("region", { name: "需要处理" })).getByText("2 项")).toBeTruthy();
    expect(screen.getByText("数据卷变成了只读")).toBeTruthy();
    expect(screen.getByText("A-NAS Fake HDD 温度 57 °C，偏高")).toBeTruthy();
    expect(screen.queryByText("健康未评估")).toBeNull();
    await user.click(screen.getByRole("button", { name: "在存储中查看磁盘与数据卷" }));
    expect(within(sections()).getByRole("button", { name: "存储" }).getAttribute("aria-current")).toBe("page");
  });

  it("lists nothing to handle when nothing is wrong", async () => {
    serve();
    const user = userEvent.setup();
    renderSettings();
    await openSection(user, "概览");
    expect(await screen.findByText("运行正常")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "需要处理" })).toBeNull();
    expect(screen.queryByRole("button", { name: "在存储中查看磁盘与数据卷" })).toBeNull();
  });

  it("lists a new version for administrators, marks 系统更新 and leads there", async () => {
    serve({ systemUpdate: { status: systemUpdateStatus({ phase: "ready", candidate: nextVersion }) } });
    const user = userEvent.setup();
    renderSettings();
    const notice = await screen.findByRole("button", { name: /有新版本 1\.0\.1-rc\.6 开发版 4e842653/ });
    expect(within(screen.getByRole("region", { name: "需要处理" })).getByText("1 项")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "在存储中查看磁盘与数据卷" })).toBeNull();
    const update = within(sections()).getByRole("button", { name: /系统更新/ });
    expect(within(update).getByText("有新版本")).toBeTruthy();
    await user.click(notice);
    expect(update.getAttribute("aria-current")).toBe("page");
    expect(await screen.findByRole("heading", { name: "1.0.1-rc.6 开发版 4e842653 可以安装" })).toBeTruthy();
  });

  it("removes an unverified candidate from the overview and sidebar until a successful read", async () => {
    const ready = systemUpdateStatus({ phase: "ready", candidate: nextVersion });
    serve({ systemUpdate: { status: ready } });
    renderSettings();
    const sidebar = within(sections()).getByRole("button", { name: /系统更新/ });
    const offer = /有新版本 1\.0\.1/;
    await screen.findByRole("button", { name: offer });
    server.use(http.get("/api/v1/system/update", ({ response }) => response(503).json(apiError("update_unavailable"))));
    act(reloadSystemUpdate);
    await waitFor(() => expect(within(sidebar).queryByText("有新版本")).toBeNull());
    expect(screen.queryByRole("button", { name: offer })).toBeNull();
    server.use(http.get("/api/v1/system/update", ({ response }) => response(200).json(ready)));
    act(reloadSystemUpdate);
    expect(await screen.findByRole("button", { name: offer })).toBeVisible();
    expect(within(sidebar).getByText("有新版本")).toBeVisible();
  });

  it.each([true, false])("shows system storage separately, observed=%s", async (observed) => {
    serve({
      hostState: {
        ...healthyState,
        system: {
          ...healthyState.system,
          storage: observed ? { totalBytes: 100 * 1024 ** 3, availableBytes: 25 * 1024 ** 3 } : undefined,
        },
      },
    });
    const user = userEvent.setup();
    renderSettings();
    await openSection(user, "概览");
    expect(await screen.findByText("系统盘空间")).toBeTruthy();
    if (observed) {
      expect(screen.getByText("可用 25.0 GiB，共 100 GiB")).toBeTruthy();
      expect(screen.queryByText("暂时无法读取")).toBeNull();
    } else {
      expect(screen.getByText("暂时无法读取")).toBeTruthy();
    }
  });

  it("reports unknown data volume usage instead of a full volume", async () => {
    serve({ volumes: [volume({ capacityBytes: 500_107_862_016, filesystemUuid: "09e275fe-794a" })] });
    const user = userEvent.setup();
    renderSettings();
    await openSection(user, "存储");
    expect(await screen.findByText("已用空间未知 · 共 466 GiB")).toBeTruthy();
    expect(screen.getByText("在线")).toBeTruthy();
    expect(screen.queryByRole("meter", { name: "数据卷已用空间" })).toBeNull();
    expect(screen.queryByRole("region", { name: "初始化数据卷" })).toBeNull();
  });

  it("shows unusable devices with reasons and never offers them for initialization", async () => {
    const unusable: Disk[] = [
      disk("observation:empty", {
        model: "",
        capacityBytes: 0,
        eligibleForDataVolume: false,
        ineligibleReasons: ["missing_model", "missing_capacity", "missing_identity"],
      }),
      ...["one", "two"].map((name) =>
        disk(`observation:${name}`, {
          model: `Bridge ${name}`,
          eligibleForDataVolume: false,
          ineligibleReasons: ["duplicate_identity"],
        }),
      ),
    ];
    serve({ hostState: { ...healthyState, disks: [...healthyState.disks, ...unusable] } });
    const user = userEvent.setup();
    renderSettings();
    await openSection(user, "存储");
    expect(await screen.findByText("未识别设备")).toBeTruthy();
    expect(screen.getByText("容量未知")).toBeTruthy();
    expect(screen.getAllByText("硬盘身份与其他设备重复，不能安全选择")).toHaveLength(2);
    await user.click(screen.getByRole("button", { name: "初始化数据卷…" }));
    const candidates = screen.getByRole("group", { name: "候选硬盘" });
    for (const box of within(candidates).getAllByRole("checkbox")) {
      const input = box as HTMLInputElement;
      expect(input.disabled).toBe(input.value.startsWith("observation:"));
    }
    expect(within(candidates).getAllByRole("checkbox")).toHaveLength(4);
  });

  it("adds a new disk to the data volume as a mirror", async () => {
    const dataDisk = disk("disk:data", {
      model: "ST500DM002-1BD142",
      capacityBytes: 500_107_862_016,
      role: "data",
      inUse: true,
      filesystems: ["btrfs"],
      eligibleForDataVolume: false,
      ineligibleReasons: ["data_volume", "in_use"],
    });
    const spareDisk = disk("disk:spare", {
      model: "ST500DM002-1BD142",
      capacityBytes: 500_107_862_016,
      filesystems: ["linux_raid_member"],
    });
    const usbDisk = disk("disk:usb", {
      model: "USB Stick",
      transport: "usb",
      removable: true,
      eligibleForDataVolume: false,
      ineligibleReasons: ["unsupported_transport", "removable"],
    });
    const plan = storagePlan("plan:add", {
      kind: "add_disks",
      layout: "mirror",
      capacityBeforeBytes: 500_107_862_016,
      capacityAfterBytes: 500_107_862_016,
      disks: [
        {
          id: "disk:spare",
          model: "ST500DM002-1BD142",
          capacityBytes: 500_107_862_016,
          fingerprint: "spare-fingerprint",
          signatures: [{ type: "linux_raid_member", label: "OrangePi3B:0" }],
        },
      ],
      confirmationPhrase: "ERASE k:spare",
      actions: [{ kind: "convert_layout", description: "在后台把数据卷从单盘转换为镜像（RAID 1），期间可以照常使用" }],
    });
    const storage = serve({
      hostState: { ...healthyState, disks: [dataDisk, spareDisk, usbDisk] },
      volumes: [
        volume({
          capacityBytes: 480 * 1024 ** 3,
          availableBytes: 280 * 1024 ** 3,
          filesystemUuid: "09e275fe-794a",
        }),
      ],
      plan,
    });
    const user = userEvent.setup();
    renderSettings();
    await openSection(user, "存储");
    expect(await screen.findByText("发现 1 块未使用的硬盘")).toBeTruthy();
    expect(screen.getAllByText("有旧数据").length).toBeGreaterThan(0);
    expect(screen.getByText("USB 等外接硬盘不能加入数据卷；可移除设备不能加入数据卷")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "设置用途…" }));
    const wizard = screen.getByRole("region", { name: "设置硬盘用途" });
    expect((within(wizard).getByRole("radio", { name: /用作备份盘/ }) as HTMLInputElement).disabled).toBe(true);
    expect((within(wizard).getByRole("checkbox", { name: /ST500DM002/ }) as HTMLInputElement).checked).toBe(true);
    await user.click(within(wizard).getByRole("button", { name: "下一步" }));
    const layouts = within(wizard).getByRole("radiogroup", { name: "冗余方式" });
    expect((within(layouts).getByRole("radio", { name: /镜像/ }) as HTMLInputElement).checked).toBe(true);
    expect(within(layouts).getByText("推荐")).toBeTruthy();
    expect(within(wizard).getByText(/不能代替备份/)).toBeTruthy();
    await user.click(within(wizard).getByRole("button", { name: "生成计划" }));

    expect(await within(wizard).findByRole("heading", { name: "破坏性操作计划" })).toBeTruthy();
    expect(storage.plans).toEqual([{ diskIds: ["disk:spare"], layout: "mirror" }]);
    expect(within(wizard).getByText("将清除：linux_raid_member（OrangePi3B:0）")).toBeTruthy();
    expect(within(wizard).getByText("硬盘上有其他系统留下的数据")).toBeTruthy();
    expect(within(wizard).getByText("镜像（RAID 1）")).toBeTruthy();
    await user.type(within(wizard).getByLabelText(/输入确认短语/), "ERASE k:spare");
    await user.click(within(wizard).getByRole("button", { name: "确认计划" }));
    await user.click(await within(wizard).findByRole("button", { name: "清除硬盘并加入数据卷" }));
    expect(await within(wizard).findByText("硬盘已加入数据卷")).toBeTruthy();
    await user.click(within(wizard).getByRole("button", { name: "完成" }));
    expect(screen.queryByRole("region", { name: "设置硬盘用途" })).toBeNull();
  });

  it("counts the disks of one model in the last warning before erasing, and names one without a model", async () => {
    const disk = storagePlan("plan:pair").disks![0];
    serve({
      plan: storagePlan("plan:pair", {
        layout: "mirror",
        disks: [
          disk,
          { ...disk, id: "disk:fake-data-02", fingerprint: "plan:pair-second" },
          { ...disk, id: "disk:fake-data-03", fingerprint: "plan:pair-third", model: "" },
        ],
        confirmationPhrase: "ERASE data-01 data-02 data-03",
      }),
    });
    const user = userEvent.setup();
    renderSettings();
    await openSection(user, "存储");
    await user.click(await screen.findByRole("button", { name: "初始化数据卷…" }));
    await user.click(screen.getByRole("button", { name: "生成格式化计划" }));
    // The plan's disk without a model is named as the disk list names it.
    expect(await screen.findByText("未识别设备")).toBeTruthy();
    await user.type(screen.getByLabelText(/输入确认短语/), "ERASE data-01 data-02 data-03");
    await user.click(screen.getByRole("button", { name: "确认计划" }));
    expect(await screen.findByText(/^2 块 A-NAS Fake HDD、未识别设备 上的全部分区和数据将被永久清除/)).toBeTruthy();
  });

  it("leaves the wizard by cancelling a plan that has not run", async () => {
    const storage = serve({ plan: storagePlan("plan:leave") });
    const user = userEvent.setup();
    renderSettings();
    await openSection(user, "存储");
    await user.click(await screen.findByRole("button", { name: "初始化数据卷…" }));
    await user.click(screen.getByRole("button", { name: "生成格式化计划" }));
    expect(await screen.findByRole("heading", { name: "破坏性操作计划" })).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "取消计划" }));
    expect(await screen.findByRole("heading", { name: "尚未创建数据卷" })).toBeTruthy();
    expect(storage.requests).toContain("POST /api/v1/storage/plans/plan%3Aleave/cancel");
    expect(screen.queryByRole("region", { name: "初始化数据卷" })).toBeNull();

    await user.click(screen.getByRole("button", { name: "初始化数据卷…" }));
    await user.click(screen.getByRole("button", { name: "生成格式化计划" }));
    await user.click(await screen.findByRole("button", { name: "取消计划并关闭" }));
    expect(await screen.findByRole("heading", { name: "尚未创建数据卷" })).toBeTruthy();
  });

  it("reports an unavailable unfinished-plan list and recovers the stopped plan after refreshing storage", async () => {
    const plan = storagePlan("plan:resume-after-read", {
      state: "needs_attention",
      step: "mount",
      failure: "the interrupted synthetic plan stopped at mount",
    });
    const storage = serve();
    let reads = 0;
    server.use(
      http.get("/api/v1/storage/plans", ({ response }) => {
        reads += 1;
        return reads === 1
          ? response.untyped(HttpResponse.json(unavailable(), { status: 503 }))
          : response(200).json({ items: [plan] });
      }),
    );
    const user = userEvent.setup();
    renderSettings();
    await openSection(user, "存储");

    expect(await screen.findByRole("alert")).toHaveTextContent("无法读取未完成的存储操作");
    expect(screen.queryByRole("button", { name: "查看并处理" })).toBeNull();
    expect(reads).toBe(1);
    await user.click(screen.getByRole("button", { name: "刷新存储状态" }));
    await user.click(await screen.findByRole("button", { name: "查看并处理" }));
    expect(screen.queryByRole("alert")).toBeNull();
    const wizard = screen.getByRole("region", { name: "初始化数据卷" });
    expect(within(wizard).getByText("需要人工处理")).toBeTruthy();
    expect(within(wizard).getByText(/the interrupted synthetic plan stopped at mount/)).toBeTruthy();
    expect(within(wizard).getByRole("button", { name: "重试" })).toBeTruthy();
    expect(reads).toBe(2);
    expect(storage.plans).toEqual([]);
    expect(storage.requests).toEqual([]);
  });

  it("follows the exact running plan after a failed list and a same-page storage refresh", async () => {
    const running = storagePlan("plan:running-after-read", { state: "running", step: "format" });
    const storage = serve({ operation: { ...running, state: "succeeded", step: undefined } });
    let reads = 0;
    server.use(
      http.get("/api/v1/storage/plans", ({ response }) => {
        reads += 1;
        return reads === 1
          ? response.untyped(HttpResponse.json(unavailable(), { status: 503 }))
          : response(200).json({ items: [running] });
      }),
    );
    const user = userEvent.setup();
    renderSettings();
    await openSection(user, "存储");
    await waitFor(() => expect(reads).toBe(1));
    await user.click(screen.getByRole("button", { name: "刷新存储状态" }));
    await waitFor(() => expect(reads).toBe(2));

    const wizard = await screen.findByRole("region", { name: "初始化数据卷" });
    expect(within(wizard).getByText("正在格式化，固态硬盘可能要几分钟…")).toBeTruthy();
    expect(await within(wizard).findByText("数据卷已创建", {}, { timeout: 2500 })).toBeTruthy();
    expect(reads).toBe(2);
    expect(storage.plans).toEqual([]);
    expect(storage.requests).toEqual(["GET /api/v1/operations/plan%3Arunning-after-read"]);
  });

  it.each([
    { signedIn: owner, expected: 2 },
    { signedIn: member, expected: 0 },
  ])(
    "keeps a healthy empty list quiet and makes $expected list reads for this role",
    async ({ signedIn, expected }) => {
      const storage = serve();
      let planReads = 0;
      let volumeReads = 0;
      server.use(
        http.get("/api/v1/storage/plans", ({ response }) => {
          planReads += 1;
          return response(200).json({ items: [] });
        }),
        http.get("/api/v1/volumes", ({ response }) => {
          volumeReads += 1;
          return response(200).json({ items: [] });
        }),
      );
      const user = userEvent.setup();
      renderSettings(signedIn);
      await openSection(user, "存储");
      expect(await screen.findByRole("heading", { name: "尚未创建数据卷" })).toBeTruthy();
      await user.click(screen.getByRole("button", { name: "刷新存储状态" }));
      await waitFor(() => expect(volumeReads).toBe(2));
      await waitFor(() => expect(planReads).toBe(expected));
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.queryByRole("button", { name: "查看并处理" })).toBeNull();
      expect(storage.plans).toEqual([]);
      expect(storage.requests).toEqual([]);
    },
  );

  it.each(["refresh", "reopen"])("ignores an older running response after %s has a newer result", async (change) => {
    let release = () => {};
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const old = storagePlan("plan:old-view", { state: "running", step: "format" });
    const newer = storagePlan("plan:new-view", { state: "needs_attention", step: "mount" });
    const storage = serve();
    let reads = 0;
    server.use(
      http.get("/api/v1/storage/plans", async ({ response }) => {
        reads += 1;
        if (reads !== 1) return response(200).json({ items: [newer] });
        await pending;
        return response(200).json({ items: [old] });
      }),
    );
    const user = userEvent.setup();
    const settings = renderSettings();
    await openSection(user, "存储");
    try {
      await waitFor(() => expect(reads).toBe(1));
      if (change === "reopen") {
        settings.close();
        settings.reopen();
        await openSection(user, "存储");
      } else {
        await user.click(screen.getByRole("button", { name: "刷新存储状态" }));
      }
      expect(await screen.findByText(/创建数据卷在“挂载”这一步停下了/)).toBeTruthy();
      await act(async () => release());
      expect(screen.getByRole("button", { name: "查看并处理" })).toBeTruthy();
      expect(screen.queryByRole("region", { name: "初始化数据卷" })).toBeNull();
      expect(storage.plans).toEqual([]);
      expect(storage.requests).toEqual([]);
    } finally {
      release();
    }
  });

  it("does not adopt a delayed running plan during local plan generation or refresh the local draft away", async () => {
    let releaseList = () => {};
    let releaseDraft = () => {};
    const pendingList = new Promise<void>((resolve) => {
      releaseList = resolve;
    });
    const pendingDraft = new Promise<void>((resolve) => {
      releaseDraft = resolve;
    });
    const old = storagePlan("plan:old-while-generating", { state: "running", step: "format" });
    const draft = storagePlan("plan:my-draft");
    const storage = serve();
    let reads = 0;
    let generates = 0;
    server.use(
      http.get("/api/v1/storage/plans", async ({ response }) => {
        reads += 1;
        await pendingList;
        return response(200).json({ items: [old] });
      }),
      http.post("/api/v1/storage/plans", async ({ response }) => {
        generates += 1;
        await pendingDraft;
        return response(201).json(draft);
      }),
    );
    const user = userEvent.setup();
    renderSettings();
    await openSection(user, "存储");
    try {
      await waitFor(() => expect(reads).toBe(1));
      await user.click(await screen.findByRole("button", { name: "初始化数据卷…" }));
      await user.click(screen.getByRole("button", { name: "生成格式化计划" }));
      await waitFor(() => expect(generates).toBe(1));
      await act(async () => releaseList());
      expect(screen.getByRole("button", { name: "正在生成…" })).toBeTruthy();
      expect(screen.queryByText("正在格式化，固态硬盘可能要几分钟…")).toBeNull();

      await act(async () => releaseDraft());
      const phrase = await screen.findByLabelText(/输入确认短语/);
      await user.type(phrase, "ERASE");
      await user.click(screen.getByRole("button", { name: "刷新存储状态" }));
      expect(phrase).toHaveValue("ERASE");
      expect(reads).toBe(1);
      expect(generates).toBe(1);
      expect(storage.requests).toEqual([]);
    } finally {
      releaseList();
      releaseDraft();
    }
  });

  it("follows a plan that runs on the device when the page comes back", async () => {
    const plan = storagePlan("plan:run", { state: "running", step: "format" });
    const storage = serve({ unfinished: [plan], operation: { ...plan, state: "succeeded", step: undefined } });
    const user = userEvent.setup();
    renderSettings();
    await openSection(user, "存储");
    const wizard = await screen.findByRole("region", { name: "初始化数据卷" });
    expect(within(wizard).getByText("正在格式化，固态硬盘可能要几分钟…")).toBeTruthy();
    expect(within(wizard).getByText(/关闭这个窗口或页面不会打断它/)).toBeTruthy();
    expect(await within(wizard).findByText("数据卷已创建")).toBeTruthy();
    expect(storage.requests).toContain("GET /api/v1/operations/plan%3Arun");
  });

  it("offers to retry a plan that stopped on the device", async () => {
    const plan = storagePlan("plan:stopped", {
      state: "needs_attention",
      step: "mount",
      expiresAt: "2026-10-21T09:10:00Z",
      failure: "the Host Agent stopped during the mount step; retrying continues after the steps that are done",
    });
    const storage = serve({ unfinished: [plan], plan });
    const user = userEvent.setup();
    renderSettings();
    await openSection(user, "存储");
    expect(await screen.findByText("上次的存储操作没有完成")).toBeTruthy();
    expect(screen.getByText(/创建数据卷在“挂载”这一步停下了/)).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "查看并处理" }));
    const wizard = screen.getByRole("region", { name: "初始化数据卷" });
    expect(within(wizard).getByText("需要人工处理")).toBeTruthy();
    expect(within(wizard).getByText(/已经完成的步骤不会重做/)).toBeTruthy();
    await user.click(within(wizard).getByRole("button", { name: "重试" }));
    expect(await within(wizard).findByText("数据卷已创建")).toBeTruthy();
    expect(storage.requests).toContain("POST /api/v1/storage/plans/plan%3Astopped/execute");
  });

  it("shows why a retried plan stopped again", async () => {
    const plan = storagePlan("plan:again", {
      kind: "add_disks",
      layout: "mirror",
      disks: [
        {
          id: "disk:fake-data-02",
          model: "A-NAS Fake HDD",
          capacityBytes: 512000000000,
          fingerprint: "again-fingerprint",
          signatures: [],
        },
      ],
      confirmationPhrase: "ERASE data-02",
      state: "needs_attention",
      step: "erase",
      expiresAt: "2026-10-21T09:10:00Z",
      failure: "the Host Agent stopped during the erase step; retrying continues after the steps that are done",
    });
    serve({
      unfinished: [plan],
      plan,
      executeFails: true,
      operation: { ...plan, step: "erase", failure: "disk identity changed after planning" },
    });
    const user = userEvent.setup();
    renderSettings();
    await openSection(user, "存储");
    await user.click(await screen.findByRole("button", { name: "查看并处理" }));
    const wizard = screen.getByRole("region", { name: "设置硬盘用途" });
    await user.click(within(wizard).getByRole("button", { name: "重试" }));
    expect(await within(wizard).findByText(/disk identity changed after planning/)).toBeTruthy();
    expect(within(wizard).queryByText(/the Host Agent stopped during the erase step/)).toBeNull();
    expect(within(wizard).queryByRole("alert")).toBeNull();
  });

  it("shows how far a conversion has come and continues a stopped one", async () => {
    const disks = ["disk:data", "disk:spare"].map((id) =>
      disk(id, { role: "data", inUse: true, eligibleForDataVolume: false, ineligibleReasons: ["data_volume"] }),
    );
    const storage = serve({
      hostState: { ...healthyState, disks },
      volumes: [
        volume({
          diskIds: ["disk:data", "disk:spare"],
          layout: "mirror",
          capacityBytes: 480 * 1024 ** 3,
          availableBytes: 280 * 1024 ** 3,
          conversion: { state: "waiting", convertedBytes: 80 * 1024 ** 3, totalBytes: 200 * 1024 ** 3 },
        }),
      ],
    });
    const user = userEvent.setup();
    renderSettings();
    await openSection(user, "存储");
    expect(await screen.findByText("转换为镜像已暂停")).toBeTruthy();
    expect(screen.getByText("Btrfs · 镜像（RAID 1） · 2 块硬盘")).toBeTruthy();
    expect(screen.getByRole("progressbar", { name: "转换为镜像" }).getAttribute("aria-valuenow")).toBe("40");
    expect(screen.getByText("转换中")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "设置用途…" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "继续转换" }));
    await waitFor(() => expect(storage.requests).toContain("POST /api/v1/volumes/volume%3Adata/conversion"));
  });

  it("adds a disk to a mirror without changing its layout", async () => {
    const members = ["disk:data", "disk:data-2"].map((id) =>
      disk(id, {
        model: "ST500DM002-1BD142",
        capacityBytes: 500_107_862_016,
        role: "data",
        inUse: true,
        eligibleForDataVolume: false,
        ineligibleReasons: ["data_volume"],
      }),
    );
    const spareDisk = disk("disk:spare", { model: "ST500DM002-1BD142", capacityBytes: 500_107_862_016 });
    const plan = storagePlan("plan:grow", {
      kind: "add_disks",
      layout: "mirror",
      capacityBeforeBytes: 500_107_862_016,
      capacityAfterBytes: 750_161_793_024,
      disks: [
        {
          id: "disk:spare",
          model: "ST500DM002-1BD142",
          capacityBytes: 500_107_862_016,
          fingerprint: "spare",
          signatures: [],
        },
      ],
      confirmationPhrase: "ERASE k:spare",
      actions: [
        { kind: "add_devices", description: "把目标硬盘加入正在使用的数据卷，已有文件保持原样" },
        {
          kind: "spread",
          description: "在后台把已有文件分散到全部硬盘，新增的空间才能全部用上，期间可以照常使用",
        },
      ],
    });
    const storage = serve({
      hostState: { ...healthyState, disks: [...members, spareDisk] },
      volumes: [
        volume({
          diskIds: ["disk:data", "disk:data-2"],
          layout: "mirror",
          capacityBytes: 465 * 1024 ** 3,
          availableBytes: 20 * 1024 ** 3,
        }),
      ],
      plan,
    });
    const user = userEvent.setup();
    renderSettings();
    await openSection(user, "存储");
    expect(await screen.findByText("可以加入数据卷，增加容量；数据卷仍为镜像（RAID 1）。")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "设置用途…" }));
    const wizard = screen.getByRole("region", { name: "设置硬盘用途" });
    expect(within(wizard).getByText("选择要加入的硬盘。加入后数据卷仍为镜像（RAID 1）：")).toBeTruthy();
    expect(within(wizard).getByText("可用容量 466 GiB → 699 GiB")).toBeTruthy();
    expect(within(wizard).queryByText("冗余方式")).toBeNull();
    expect(within(wizard).queryByRole("button", { name: "下一步" })).toBeNull();
    await user.click(within(wizard).getByRole("button", { name: "生成计划" }));

    expect(await within(wizard).findByRole("heading", { name: "破坏性操作计划" })).toBeTruthy();
    expect(storage.plans).toEqual([{ diskIds: ["disk:spare"] }]);
    expect(within(wizard).getByText(/把已有文件分散到全部硬盘/)).toBeTruthy();
  });

  it("shows the space a mirror cannot use yet and spreads its files again", async () => {
    const disks = ["disk:data", "disk:data-2", "disk:data-3"].map((id) =>
      disk(id, { role: "data", inUse: true, eligibleForDataVolume: false, ineligibleReasons: ["data_volume"] }),
    );
    const storage = serve({
      hostState: { ...healthyState, disks },
      volumes: [
        volume({
          diskIds: ["disk:data", "disk:data-2", "disk:data-3"],
          layout: "mirror",
          capacityBytes: 698 * 1024 ** 3,
          availableBytes: 40 * 1024 ** 3,
          spread: { state: "waiting", unusableBytes: 230 * 1024 ** 3 },
        }),
      ],
    });
    const user = userEvent.setup();
    renderSettings();
    await openSection(user, "存储");
    expect(await screen.findByText("分散文件已暂停")).toBeTruthy();
    expect(screen.getByText(/系统会在 15 分钟内接着分散/)).toBeTruthy();
    expect(screen.getByText("还有 230 GiB 空间要等文件分散完才能使用")).toBeTruthy();
    expect(screen.getByText("Btrfs · 镜像（RAID 1） · 3 块硬盘")).toBeTruthy();
    expect(screen.queryByText("转换中")).toBeNull();
    await user.click(screen.getByRole("button", { name: "继续分散" }));
    await waitFor(() => expect(storage.requests).toContain("POST /api/v1/volumes/volume%3Adata/conversion"));
  });

  it("says when spreading left space unusable", async () => {
    serve({
      hostState: { ...healthyState, disks: spreadMirrorDisks },
      volumes: [spreadMirror({ state: "stopped", unusableBytes: 120 * 1024 ** 3 })],
    });
    const user = userEvent.setup();
    renderSettings();
    await openSection(user, "存储");
    expect(await screen.findByText("分散后仍有空间用不上")).toBeTruthy();
    expect(screen.getByText("还有 120 GiB 空间用不上")).toBeTruthy();
    expect(screen.getByRole("button", { name: "继续分散" })).toBeTruthy();
  });

  it("keeps new disks out while a balance still runs after the space became usable", async () => {
    serve({
      hostState: { ...healthyState, disks: [...spreadMirrorDisks, disk("disk:spare")] },
      volumes: [spreadMirror({ state: "running", unusableBytes: 0 })],
    });
    const user = userEvent.setup();
    renderSettings();
    await openSection(user, "存储");
    expect(await screen.findByText("正在把文件分散到全部硬盘")).toBeTruthy();
    expect(screen.queryByText(/空间要等文件分散完才能使用/)).toBeNull();
    expect(screen.getByText("文件分散完后才能加入新硬盘。")).toBeTruthy();
    expect((screen.getByRole("button", { name: "设置用途…" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("creates a mirror when two disks are chosen for a new data volume", async () => {
    const second = disk("disk:fake-data-02");
    const diskIds = ["disk:fake-data-01", "disk:fake-data-02"];
    const storage = serve({
      hostState: { ...healthyState, disks: [healthyState.disks[0], second] },
      plan: storagePlan("plan:span", {
        layout: "span",
        capacityAfterBytes: 1024000000000,
        disks: diskIds.map((id) => ({
          id,
          model: "A-NAS Fake HDD",
          capacityBytes: 512000000000,
          fingerprint: `${id}-fingerprint`,
          signatures: [],
        })),
      }),
    });
    const user = userEvent.setup();
    renderSettings();
    await openSection(user, "存储");
    await user.click(await screen.findByRole("button", { name: "初始化数据卷…" }));
    const wizard = screen.getByRole("region", { name: "初始化数据卷" });
    const boxes = within(wizard).getAllByRole("checkbox");
    await user.click(boxes[0]);
    expect(within(wizard).getByRole("button", { name: "生成格式化计划" })).toBeTruthy();
    await user.click(boxes[1]);
    await user.click(within(wizard).getByRole("button", { name: "下一步" }));
    expect(within(wizard).getAllByText("477 GiB").length).toBeGreaterThan(0);
    await user.click(within(wizard).getByText("扩容"));
    expect((within(wizard).getByRole("radio", { name: /扩容/ }) as HTMLInputElement).checked).toBe(true);
    await user.click(within(wizard).getByRole("button", { name: "生成格式化计划" }));
    expect(await within(wizard).findByRole("heading", { name: "破坏性操作计划" })).toBeTruthy();
    expect(storage.plans).toEqual([{ diskIds, layout: "span" }]);
  });

  it("replaces the missing disk of a mirror with a disk at least as large", async () => {
    const replacement = storagePlan("plan:replace", {
      kind: "replace_disk",
      layout: "mirror",
      capacityBeforeBytes: 500_107_862_016,
      capacityAfterBytes: 500_107_862_016,
      disks: [
        {
          id: "disk:large",
          model: "WDC WD10EZEX",
          capacityBytes: 1_000_204_886_016,
          fingerprint: "large-fingerprint",
          signatures: [],
        },
      ],
      confirmationPhrase: "ERASE k:large",
      actions: [
        { kind: "replace_disk", description: "用剩下那块硬盘上的副本，把缺少的硬盘的数据重建到这块硬盘上" },
        { kind: "restore_redundancy", description: "把缺少硬盘期间只存了一份的数据转回镜像" },
      ],
    });
    const storage = serve({ ...degradedMirror(), plan: replacement });
    const user = userEvent.setup();
    renderSettings();
    await openSection(user, "存储");
    expect(await screen.findByText("缺少硬盘")).toBeTruthy();
    expect(screen.getByText("Btrfs · 镜像（RAID 1） · 2 块硬盘")).toBeTruthy();
    const missing = screen.getByRole("region", { name: "缺少的硬盘" });
    expect(within(missing).getByText("缺少 1 块硬盘")).toBeTruthy();
    expect(within(missing).getByText("在更换硬盘之前，新写入的数据只有一份。")).toBeTruthy();
    const members = screen.getByRole("list", { name: "组成数据卷的硬盘" });
    const [present, gone] = within(members).getAllByRole("listitem");
    expect(within(present).queryByText("缺少")).toBeNull();
    expect(within(gone).getByText("ST500DM002-1BD142")).toBeTruthy();
    expect(within(gone).getByText("缺少")).toBeTruthy();
    expect(within(gone).getByText("disk:gone")).toBeTruthy();
    // Only a replacement fits a mirror without a disk.
    expect(screen.queryByRole("button", { name: "设置用途…" })).toBeNull();

    await user.click(within(missing).getByRole("button", { name: "更换硬盘…" }));
    const wizard = screen.getByRole("region", { name: "更换硬盘" });
    expect(
      within(wizard).getByText(/替换缺少的 ST500DM002-1BD142（disk:gone）。选择一块不小于 466 GiB 的硬盘/),
    ).toBeTruthy();
    const large = within(wizard).getByRole("radio", { name: /WDC WD10EZEX/ }) as HTMLInputElement;
    const small = within(wizard).getByRole("radio", { name: /Small SSD/ }) as HTMLInputElement;
    expect(large.checked).toBe(true);
    expect(small.disabled).toBe(true);
    expect(within(wizard).getByText("容量小于缺少的硬盘")).toBeTruthy();
    expect(within(wizard).queryByRole("radiogroup", { name: "冗余方式" })).toBeNull();
    expect(within(wizard).queryByRole("button", { name: "下一步" })).toBeNull();
    await user.click(within(wizard).getByRole("button", { name: "生成计划" }));

    expect(await within(wizard).findByRole("heading", { name: "破坏性操作计划" })).toBeTruthy();
    expect(storage.plans).toEqual([{ diskIds: ["disk:large"] }]);
    expect(within(wizard).getByText("ST500DM002-1BD142（disk:gone）")).toBeTruthy();
    expect(within(wizard).getByText(/把缺少的硬盘的数据重建到这块硬盘上/)).toBeTruthy();
    await user.type(within(wizard).getByLabelText(/输入确认短语/), "ERASE k:large");
    await user.click(within(wizard).getByRole("button", { name: "确认计划" }));
    expect(await within(wizard).findByText(/然后替换缺少的硬盘并重建镜像/)).toBeTruthy();
    await user.click(within(wizard).getByRole("button", { name: "清除硬盘并重建镜像" }));
    expect(await within(wizard).findByText("硬盘已更换")).toBeTruthy();
    await user.click(within(wizard).getByRole("button", { name: "完成" }));
    expect(screen.queryByRole("region", { name: "更换硬盘" })).toBeNull();
  });

  it("follows the rebuild of a replaced disk when the page comes back", async () => {
    const plan = storagePlan("plan:rebuild", {
      kind: "replace_disk",
      layout: "mirror",
      state: "running",
      step: "replace",
      progress: 52,
    });
    serve({ ...degradedMirror(), unfinished: [plan], operation: { ...plan, state: "succeeded", step: undefined } });
    const user = userEvent.setup();
    renderSettings();
    await openSection(user, "存储");
    const wizard = await screen.findByRole("region", { name: "更换硬盘" });
    expect(within(wizard).getByText("正在重建 52%")).toBeTruthy();
    expect(within(wizard).getByRole("progressbar", { name: "重建" }).getAttribute("aria-valuenow")).toBe("52");
    expect(await within(wizard).findByText("硬盘已更换")).toBeTruthy();
  });

  it("says when the smaller disk cannot replace the missing one", async () => {
    serve(degradedMirror());
    server.use(http.post("/api/v1/storage/plans", ({ response }) => response(422).json(apiError("disk_too_small"))));
    const user = userEvent.setup();
    renderSettings();
    await openSection(user, "存储");
    await user.click(await screen.findByRole("button", { name: "更换硬盘…" }));
    await user.click(screen.getByRole("button", { name: "生成计划" }));
    expect(await screen.findByText("这块硬盘比缺少的硬盘小，请换一块容量不小于它的硬盘。")).toBeTruthy();
  });

  it.each([
    [undefined, null],
    [{ state: "running" as const, convertedBytes: 82 * 1024 ** 3, totalBytes: 200 * 1024 ** 3 }, "41"],
  ])("shows a mirror restoring its redundancy, conversion=%o", async (conversion, percent) => {
    const disks = ["disk:data", "disk:new"].map((id) =>
      disk(id, { role: "data", inUse: true, eligibleForDataVolume: false, ineligibleReasons: ["data_volume"] }),
    );
    serve({
      hostState: { ...healthyState, disks },
      volumes: [volume({ diskIds: ["disk:data", "disk:new"], layout: "mirror", restoring: true, conversion })],
    });
    const user = userEvent.setup();
    renderSettings();
    await openSection(user, "存储");
    expect(await screen.findByText("恢复中")).toBeTruthy();
    expect(screen.getByText("正在恢复冗余")).toBeTruthy();
    expect(screen.getByRole("progressbar", { name: "恢复冗余" }).getAttribute("aria-valuenow")).toBe(percent);
    expect(screen.queryByRole("region", { name: "缺少的硬盘" })).toBeNull();
    expect(screen.queryByText(/转换为镜像/)).toBeNull();
  });

  it("lists the missing disk of an offline span without offering a replacement", async () => {
    serve({
      hostState: { ...healthyState, disks: [disk("disk:data", { filesystems: ["btrfs"] })] },
      volumes: [
        volume({
          diskIds: ["disk:data", "disk:gone"],
          layout: "span",
          state: "unavailable",
          missingDisks: [{ id: "disk:gone", model: "ST500DM002-1BD142", capacityBytes: 500_107_862_016 }],
        }),
      ],
    });
    const user = userEvent.setup();
    renderSettings();
    await openSection(user, "存储");
    expect(await screen.findByText("离线")).toBeTruthy();
    expect(screen.getByText("Btrfs · 扩容（不冗余） · 2 块硬盘")).toBeTruthy();
    const missing = screen.getByRole("region", { name: "缺少的硬盘" });
    expect(within(missing).getByText("接回缺少的硬盘并重启设备后，数据卷恢复在线。")).toBeTruthy();
    expect(screen.getByText("disk:gone")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "更换硬盘…" })).toBeNull();
    // The disk left over is the volume's, not a spare.
    expect(screen.getByText("数据盘")).toBeTruthy();
    expect(screen.queryByText(/块未使用的硬盘/)).toBeNull();
  });

  it("resets a member password from a form inside the window", async () => {
    const prompt = vi.spyOn(window, "prompt");
    serve();
    const members = membersHandlers([owner.user, alice]);
    server.use(...members.handlers);
    const user = userEvent.setup();
    renderSettings();
    await openSection(user, "用户与权限");
    const accounts = screen.getByRole("region", { name: "账号" });
    expect(await within(accounts).findByText("成员")).toBeTruthy();
    expect(within(accounts).getByText("管理员")).toBeTruthy();
    expect(screen.getByText("你")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "alice 的更多操作" }));
    await user.click(screen.getByRole("menuitem", { name: "重置密码…" }));
    const form = screen.getByRole("form", { name: "重置 alice 的密码" });
    // A browser files alice's new password under alice, not the administrator. The
    // hidden account field has no role or name to find it by.
    expect(form.querySelector<HTMLInputElement>("input[autocomplete=username]")?.value).toBe("alice");
    await user.type(within(form).getByLabelText("新密码"), "temporary password 1");
    await user.click(within(form).getByRole("button", { name: "确认重置" }));
    expect(await screen.findByText(/已重置 alice 的密码/)).toBeTruthy();
    expect(prompt).not.toHaveBeenCalled();
    expect(members.sent.resets).toEqual([
      { path: "/api/v1/users/user%3Aalice/credential", body: { password: "temporary password 1" } },
    ]);

    await user.click(screen.getByRole("button", { name: "修改我的密码" }));
    expect(within(sections()).getByRole("button", { name: "我的账号" }).getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("form", { name: "修改密码" })).toBeTruthy();
    // The request opens the form once; coming back to My account later does not.
    await openSection(user, "概览");
    await openSection(user, "我的账号");
    expect(screen.queryByRole("form", { name: "修改密码" })).toBeNull();
  });

  it("checks a new member's name and password against the NAS rules before creating it", async () => {
    serve();
    const members = membersHandlers([owner.user]);
    server.use(...members.handlers);
    const user = userEvent.setup();
    renderSettings();
    await openSection(user, "用户与权限");
    await user.click(await screen.findByRole("button", { name: "添加成员" }));
    const form = screen.getByRole("form", { name: "添加成员" });
    expect(within(form).getByText(/3–32 位英文字母/)).toBeTruthy();
    // A browser files the initial password under the new member, not the administrator.
    expect(within(form).getByLabelText("账号").getAttribute("autocomplete")).toBe("username");

    await user.type(within(form).getByLabelText("账号"), "Shared");
    await user.type(within(form).getByLabelText("初始密码"), "carol password 1");
    await user.click(within(form).getByRole("button", { name: "创建成员" }));
    expect(await within(form).findByText("“shared”留给系统使用，请换一个账号名")).toBeTruthy();
    expect(members.sent.created).toHaveLength(0);

    await user.clear(within(form).getByLabelText("账号"));
    await user.type(within(form).getByLabelText("账号"), "Carol");
    await user.clear(within(form).getByLabelText("初始密码"));
    await user.type(within(form).getByLabelText("初始密码"), "x".repeat(65));
    await user.click(within(form).getByRole("button", { name: "创建成员" }));
    expect(await within(form).findByText("密码最多 64 个字符")).toBeTruthy();
    expect(members.sent.created).toHaveLength(0);

    await user.clear(within(form).getByLabelText("初始密码"));
    await user.type(within(form).getByLabelText("初始密码"), "carol password 1");
    await user.click(within(form).getByRole("button", { name: "创建成员" }));
    expect(await screen.findByText("已添加成员 carol。")).toBeTruthy();
    // The account field is written as the NAS stores the name while it is typed.
    expect(members.sent.created).toEqual([{ username: "carol", password: "carol password 1" }]);
  });

  it("asks for confirmation before disabling a member", async () => {
    serve();
    const members = membersHandlers([owner.user, alice]);
    server.use(...members.handlers);
    const user = userEvent.setup();
    renderSettings();
    await openSection(user, "用户与权限");
    await user.click(await screen.findByRole("button", { name: "alice 的更多操作" }));
    await user.click(screen.getByRole("menuitem", { name: "禁用账号…" }));
    const confirm = screen.getByRole("form", { name: "禁用 alice" });
    expect(members.sent.disabled).toHaveLength(0);

    await user.click(within(confirm).getByRole("button", { name: "取消" }));
    expect(screen.queryByRole("form", { name: "禁用 alice" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "alice 的更多操作" }));
    await user.click(screen.getByRole("menuitem", { name: "禁用账号…" }));
    await user.click(
      within(screen.getByRole("form", { name: "禁用 alice" })).getByRole("button", { name: "禁用账号" }),
    );
    expect(await screen.findByText("已禁用 alice。")).toBeTruthy();
    expect(members.sent.disabled).toEqual(["/api/v1/users/user%3Aalice/disable"]);
  });

  it("enables a disabled member again with the password it had", async () => {
    serve();
    const members = membersHandlers([owner.user, { ...alice, status: "disabled" }]);
    server.use(...members.handlers);
    const user = userEvent.setup();
    renderSettings();
    await openSection(user, "用户与权限");
    expect(await screen.findByText("已禁用")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "alice 的更多操作" }));
    expect(screen.queryByRole("menuitem", { name: "禁用账号…" })).toBeNull();
    await user.click(screen.getByRole("menuitem", { name: "重新启用…" }));
    const confirm = screen.getByRole("form", { name: "重新启用 alice" });
    expect(within(screen.getByRole("dialog")).getByText(/原来的密码/)).toBeTruthy();
    await user.click(within(confirm).getByRole("button", { name: "重新启用" }));
    expect(await screen.findByText("已重新启用 alice。")).toBeTruthy();
    expect(members.sent.enabled).toEqual(["/api/v1/users/user%3Aalice/enable"]);
  });

  it.each(["confirmed", "wrong account", "incomplete"])(
    "deletes a disabled member after confirmation (%s receipt)",
    async (receipt) => {
      // Radix's radio group sizes the input it keeps in a form with
      // ResizeObserver, which jsdom lacks.
      globalThis.ResizeObserver ??= class {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
      serve();
      const members = membersHandlers([owner.user, { ...alice, status: "disabled" }]);
      server.use(...members.handlers);
      const user = userEvent.setup();
      renderSettings();
      await openSection(user, "用户与权限");
      await user.click(await screen.findByRole("button", { name: "alice 的更多操作" }));
      await user.click(screen.getByRole("menuitem", { name: "删除账号…" }));
      server.use(http.untyped.get("/api/v1/users", () => HttpResponse.error()));
      if (receipt !== "confirmed") {
        const other = {
          ...alice,
          id: "other",
          status: "disabled",
          deletion: {
            dueAt: "2027-01-12T10:00:00Z",
            started: false,
            personalSpace: "transfer",
            library: "delete",
          },
        };
        server.use(
          http.untyped.put("/api/v1/users/:userId/deletion", () =>
            HttpResponse.json(receipt === "wrong account" ? other : { id: alice.id }),
          ),
        );
      }
      const form = screen.getByRole("form", { name: "删除 alice" });
      expect(within(form).getByText("放进你个人空间的“alice 的文件”文件夹")).toBeTruthy();
      const library = within(form).getByRole("group", { name: "私有图库" });
      await user.click(within(library).getByRole("radio", { name: "一并删除" }));
      expect(within(form).getByText("连同图库回收站一起删除")).toBeTruthy();
      await user.type(within(form).getByLabelText("你的密码"), "owner password 1");
      await user.click(within(form).getByRole("button", { name: "删除账号" }));
      if (receipt !== "confirmed") {
        await screen.findByText(/未能核对删除计划/);
        await screen.findByText("网络连接中断，请检查网络后重试");
        expect(screen.queryByText(/alice 将于/)).toBeNull();
        expect(screen.queryByText(/待删除 ·/)).toBeNull();
        return;
      }
      expect(await screen.findByText(/alice 将于.*删除，在此之前可以撤销。/)).toBeTruthy();
      await screen.findByText("网络连接中断，请检查网络后重试");
      await user.click(screen.getByRole("button", { name: "alice 的更多操作" }));
      expect(screen.getByRole("menuitem", { name: "撤销删除…" })).toBeVisible();
      expect(members.sent.deletions).toEqual([
        {
          path: "/api/v1/users/user%3Aalice/deletion",
          body: { password: "owner password 1", personalSpace: "transfer", library: "delete" },
        },
      ]);
    },
  );

  it("keeps a member waiting to be deleted, which stays disabled", async () => {
    serve();
    const waiting = {
      ...alice,
      status: "disabled" as const,
      deletion: {
        dueAt: "2026-12-16T10:00:00Z",
        personalSpace: "transfer" as const,
        library: "delete" as const,
        started: false,
      },
    };
    const members = membersHandlers([owner.user, waiting]);
    server.use(...members.handlers);
    const user = userEvent.setup();
    renderSettings();
    await openSection(user, "用户与权限");
    expect(await screen.findByText(/待删除 · .*删除/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "alice 的更多操作" }));
    expect(screen.queryByRole("menuitem", { name: "重新启用…" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "重置密码…" })).toBeNull();
    await user.click(screen.getByRole("menuitem", { name: "撤销删除…" }));
    await user.click(
      within(screen.getByRole("form", { name: "撤销删除 alice" })).getByRole("button", { name: "撤销删除" }),
    );
    expect(await screen.findByText("已撤销删除 alice，账号仍为禁用。")).toBeTruthy();
    expect(members.sent.cancelled).toEqual(["/api/v1/users/user%3Aalice/deletion"]);
  });
});

describe("storage execution receipts", () => {
  const plan = storagePlan("plan:receipt");
  const operationPath = "/api/v1/operations/plan%3Areceipt";
  const executePath = "/api/v1/storage/plans/plan%3Areceipt/execute";

  async function confirmedWizard(user: ReturnType<typeof userEvent.setup>) {
    await openSection(user, "存储");
    await user.click(await screen.findByRole("button", { name: "初始化数据卷…" }));
    const wizard = within(screen.getByRole("region", { name: "初始化数据卷" }));
    await user.click(wizard.getByRole("button", { name: "生成格式化计划" }));
    await user.type(await wizard.findByLabelText(/输入确认短语/), plan.confirmationPhrase!);
    await user.click(wizard.getByRole("button", { name: "确认计划" }));
    return wizard;
  }

  function expectAwaitingReceipt(wizard: ReturnType<typeof within>) {
    expect(wizard.getByText("执行结果待确认")).toBeVisible();
    expect(wizard.getByRole("alert")).toHaveTextContent("尚不能确认");
    expect(wizard.queryByRole("button", { name: "清除硬盘并创建数据卷" })).toBeNull();
    expect(wizard.queryByRole("button", { name: /取消计划|重新开始/ })).toBeNull();
    expect(wizard.queryByText(/执行中 · running|数据卷已创建/)).toBeNull();
  }

  it.each(["received", "lost"] as const)("follows the submitted plan when its response is %s", async (mode) => {
    serve({ plan });
    const posts: string[] = [];
    const reads: string[] = [];
    const running = { ...plan, state: "running" as const, step: "format" as const };
    server.use(
      http.post("/api/v1/storage/plans/{planId}/execute", ({ request, response }) => {
        posts.push(pathOf(request));
        return mode === "received" ? response(202).json(running) : HttpResponse.error();
      }),
      http.get("/api/v1/operations/{operationId}", ({ request, response }) => {
        reads.push(pathOf(request));
        const succeeded = mode === "received" || reads.length > 1;
        return response(200).json(succeeded ? { ...plan, state: "succeeded" } : running);
      }),
    );
    const user = userEvent.setup();
    renderSettings();
    const wizard = await confirmedWizard(user);
    expect(posts).toEqual([]);
    expect(reads).toEqual([]);
    await user.click(await wizard.findByRole("button", { name: "清除硬盘并创建数据卷" }));
    expect(await wizard.findByText("正在格式化，固态硬盘可能要几分钟…")).toBeVisible();
    expect(wizard.queryByRole("button", { name: "清除硬盘并创建数据卷" })).toBeNull();
    expect(await wizard.findByText("数据卷已创建", {}, { timeout: 3000 })).toBeVisible();
    expect(reads).toEqual(Array(mode === "lost" ? 2 : 1).fill(operationPath));
    expect(posts).toEqual([executePath]);
  });

  it("keeps an uncertain receipt through failed, missing, empty and untrusted reads", async () => {
    const sent = serve({ plan });
    const posts: string[] = [];
    const reads: string[] = [];
    server.use(
      http.post("/api/v1/storage/plans/{planId}/execute", ({ request }) => {
        posts.push(pathOf(request));
        return HttpResponse.error();
      }),
      http.get("/api/v1/operations/{operationId}", ({ request, response }) => {
        reads.push(pathOf(request));
        switch (reads.length) {
          case 1:
            return HttpResponse.error();
          case 2:
            return response.untyped(HttpResponse.json(apiError("not_found"), { status: 404 }));
          case 3:
            return response.untyped(HttpResponse.json(null));
          case 4:
            return response(200).json({ ...plan, id: "plan:unrelated", state: "succeeded" });
          default:
            return response(200).json({ ...plan, state: "succeeded" });
        }
      }),
    );
    const user = userEvent.setup();
    const view = renderSettings();
    let wizard = await confirmedWizard(user);
    await user.click(await wizard.findByRole("button", { name: "清除硬盘并创建数据卷" }));
    await waitFor(() => expectAwaitingReceipt(wizard));
    expect(reads).toEqual([operationPath]);
    await openSection(user, "概览");
    expect(screen.queryByRole("region", { name: "初始化数据卷" })).toBeNull();
    view.close();
    view.reopen();
    await openSection(user, "存储");
    wizard = within(await screen.findByRole("region", { name: "初始化数据卷" }));
    expectAwaitingReceipt(wizard);
    expect(reads).toEqual([operationPath]);

    const refresh = screen.getByRole("button", { name: "刷新存储状态" });
    for (const count of [2, 3, 4]) {
      await waitFor(() => expect(refresh).toBeEnabled());
      await user.click(refresh);
      await waitFor(() => expect(reads).toHaveLength(count));
      await waitFor(() => expectAwaitingReceipt(wizard));
    }
    await waitFor(() => expect(refresh).toBeEnabled());
    await user.click(refresh);
    expect(await wizard.findByText("数据卷已创建")).toBeVisible();
    expect(reads).toEqual(Array(5).fill(operationPath));
    expect(posts).toEqual([executePath]);
    expect(sent.plans).toHaveLength(1);
    expect(sent.requests).toEqual(["POST /api/v1/storage/plans/plan%3Areceipt/confirm"]);
  });

  it("allows read-only storage overview while the plan cannot be read", async () => {
    const sent = serve({ plan });
    const posts: string[] = [];
    const reads: string[] = [];
    let volumeReads = 0;
    let settled = false;
    server.use(
      http.post("/api/v1/storage/plans/{planId}/execute", ({ request }) => {
        posts.push(pathOf(request));
        return HttpResponse.error();
      }),
      http.get("/api/v1/operations/{operationId}", ({ request, response }) => {
        reads.push(pathOf(request));
        return settled ? response(200).json({ ...plan, state: "succeeded" }) : HttpResponse.error();
      }),
      http.get("/api/v1/volumes", ({ response }) => {
        volumeReads++;
        return response(200).json({ items: [] });
      }),
    );
    const user = userEvent.setup();
    renderSettings();
    const wizard = await confirmedWizard(user);
    await user.click(await wizard.findByRole("button", { name: "清除硬盘并创建数据卷" }));
    await waitFor(() => expectAwaitingReceipt(wizard));
    await user.click(wizard.getByRole("button", { name: "收起向导，查看存储概况" }));
    expect(screen.queryByRole("region", { name: "初始化数据卷" })).toBeNull();
    expect(screen.getByRole("heading", { name: "存储操作结果待确认" })).toBeVisible();
    expect(screen.getByRole("heading", { name: "上次读取未发现数据卷" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "初始化数据卷…" })).toBeNull();

    const previousVolumeReads = volumeReads;
    await user.click(screen.getByRole("button", { name: "刷新存储状态" }));
    await waitFor(() => {
      expect(reads).toHaveLength(2);
      expect(volumeReads).toBeGreaterThan(previousVolumeReads);
    });
    expect(screen.getByRole("heading", { name: "存储操作结果待确认" })).toBeVisible();

    await user.click(screen.getByRole("button", { name: "查看待确认计划" }));
    const reopened = within(screen.getByRole("region", { name: "初始化数据卷" }));
    await waitFor(() => expectAwaitingReceipt(reopened));
    await user.click(reopened.getByRole("button", { name: "收起向导，查看存储概况" }));

    settled = true;
    await user.click(screen.getByRole("button", { name: "刷新存储状态" }));
    expect(await screen.findByText("数据卷已创建")).toBeVisible();
    expect(screen.queryByRole("heading", { name: "存储操作结果待确认" })).toBeNull();
    expect(reads).toEqual(Array(3).fill(operationPath));
    expect(posts).toEqual([executePath]);
    expect(sent.plans).toHaveLength(1);
    expect(sent.requests).toEqual(["POST /api/v1/storage/plans/plan%3Areceipt/confirm"]);
  });

  it.each([
    ["继续转换", { conversion: { state: "waiting", convertedBytes: 80, totalBytes: 200 } }],
    ["继续分散", { spread: { state: "waiting", unusableBytes: 120 } }],
  ] as const)("does not offer %s in the overview while a receipt is unknown", async (label, progress) => {
    serve({ plan });
    let items: Volume[] = [];
    server.use(
      http.post("/api/v1/storage/plans/{planId}/execute", () => HttpResponse.error()),
      http.get("/api/v1/operations/{operationId}", () => HttpResponse.error()),
      http.get("/api/v1/volumes", ({ response }) => response(200).json({ items })),
    );
    const user = userEvent.setup();
    renderSettings();
    const wizard = await confirmedWizard(user);
    await user.click(await wizard.findByRole("button", { name: "清除硬盘并创建数据卷" }));
    await waitFor(() => expectAwaitingReceipt(wizard));
    items = [volume({ layout: "mirror", ...progress })];
    await user.click(wizard.getByRole("button", { name: "收起向导，查看存储概况" }));
    await user.click(screen.getByRole("button", { name: "刷新存储状态" }));
    expect(await screen.findByRole("heading", { name: "数据卷" })).toBeVisible();
    expect(screen.queryByRole("button", { name: label })).toBeNull();
  });

  // The device keeps a plan whose time ran out as confirmed until it is asked to run it.
  it.each(["again", "cancel", "too late"] as const)(
    "gives a plan the device has not started back to the administrator: %s",
    async (next) => {
      const sent = serve({ plan });
      const posts: string[] = [];
      let reads = 0;
      server.use(
        http.post("/api/v1/storage/plans/{planId}/execute", ({ request, response }) => {
          posts.push(pathOf(request));
          return posts.length === 1 ? HttpResponse.error() : response(202).json({ ...plan, state: "succeeded" });
        }),
        http.get("/api/v1/operations/{operationId}", ({ response }) => {
          reads++;
          const late = next === "too late" ? { expiresAt: "2000-01-01T00:00:00Z" } : {};
          return response(200).json({ ...plan, ...late, state: "confirmed" });
        }),
      );
      const user = userEvent.setup();
      renderSettings();
      const wizard = await confirmedWizard(user);
      await user.click(await wizard.findByRole("button", { name: "清除硬盘并创建数据卷" }));
      expect(await wizard.findByText(/设备还没有开始执行这项计划/)).toBeVisible();
      expect(wizard.queryByText("执行结果待确认")).toBeNull();
      expect(posts).toEqual([executePath]);
      expect(reads).toBe(1);
      if (next === "again") {
        await user.click(wizard.getByRole("button", { name: "清除硬盘并创建数据卷" }));
        expect(await wizard.findByText("数据卷已创建")).toBeVisible();
        expect(wizard.queryByRole("alert")).toBeNull();
        expect(posts).toEqual([executePath, executePath]);
        return;
      }
      if (next === "cancel") {
        await user.click(wizard.getByRole("button", { name: "取消计划" }));
        expect(await screen.findByRole("button", { name: "初始化数据卷…" })).toBeVisible();
        expect(sent.requests).toContain("POST /api/v1/storage/plans/plan%3Areceipt/cancel");
      } else {
        expect(wizard.queryByRole("button", { name: "清除硬盘并创建数据卷" })).toBeNull();
        await user.click(wizard.getByRole("button", { name: "重新开始" }));
        expect(await wizard.findByRole("button", { name: "生成格式化计划" })).toBeVisible();
      }
      expect(posts).toEqual([executePath]);
    },
  );

  it("shows the wizard again when a plan run a second time loses its answer too", async () => {
    serve({ plan });
    let offline = true;
    server.use(
      http.post("/api/v1/storage/plans/{planId}/execute", () => HttpResponse.error()),
      http.get("/api/v1/operations/{operationId}", ({ response }) =>
        offline ? HttpResponse.error() : response(200).json({ ...plan, state: "confirmed" }),
      ),
    );
    const user = userEvent.setup();
    renderSettings();
    const first = await confirmedWizard(user);
    await user.click(await first.findByRole("button", { name: "清除硬盘并创建数据卷" }));
    await waitFor(() => expectAwaitingReceipt(first));
    await user.click(first.getByRole("button", { name: "收起向导，查看存储概况" }));
    offline = false;
    await user.click(screen.getByRole("button", { name: "刷新存储状态" }));
    const second = within(await screen.findByRole("region", { name: "初始化数据卷" }));
    offline = true;
    await user.click(second.getByRole("button", { name: "清除硬盘并创建数据卷" }));
    await waitFor(() => expectAwaitingReceipt(second));
    expect(screen.queryByRole("heading", { name: "存储操作结果待确认" })).toBeNull();
  });

  it.each([
    ["expired", "计划已过期"],
    ["cancelled", "计划已取消"],
  ] as const)("only offers local restart after an authoritative %s status", async (state, label) => {
    const sent = serve({ plan });
    const posts: string[] = [];
    let reads = 0;
    server.use(
      http.post("/api/v1/storage/plans/{planId}/execute", ({ request }) => {
        posts.push(pathOf(request));
        return HttpResponse.error();
      }),
      http.get("/api/v1/operations/{operationId}", ({ response }) => {
        reads++;
        return response(200).json({ ...plan, state });
      }),
    );
    const user = userEvent.setup();
    renderSettings();
    const wizard = await confirmedWizard(user);
    await user.click(await wizard.findByRole("button", { name: "清除硬盘并创建数据卷" }));
    expect(await wizard.findByText(label)).toBeVisible();
    await user.click(wizard.getByRole("button", { name: "重新开始" }));
    expect(wizard.getByRole("button", { name: "生成格式化计划" })).toBeVisible();
    expect(reads).toBe(1);
    expect(posts).toEqual([executePath]);
    expect(sent.plans).toHaveLength(1);
    expect(sent.requests).toEqual(["POST /api/v1/storage/plans/plan%3Areceipt/confirm"]);
  });

  it("shows the recorded stop reason for a submitted plan without retrying it", async () => {
    const sent = serve({ plan });
    const posts: string[] = [];
    const reads: string[] = [];
    server.use(
      http.post("/api/v1/storage/plans/{planId}/execute", ({ request }) => {
        posts.push(pathOf(request));
        return HttpResponse.error();
      }),
      http.get("/api/v1/operations/{operationId}", ({ request, response }) => {
        reads.push(pathOf(request));
        return response(200).json({ ...plan, state: "needs_attention", step: "mount", failure: "synthetic stop" });
      }),
    );
    const user = userEvent.setup();
    renderSettings();
    const wizard = await confirmedWizard(user);
    await user.click(await wizard.findByRole("button", { name: "清除硬盘并创建数据卷" }));
    expect(await wizard.findByText(/synthetic stop/)).toBeVisible();
    expect(wizard.getByRole("button", { name: "重试" })).toBeEnabled();
    expect(reads).toEqual([operationPath]);
    expect(posts).toEqual([executePath]);
    expect(sent.requests).toEqual(["POST /api/v1/storage/plans/plan%3Areceipt/confirm"]);
  });

  it.each([
    [409, "plan_state_conflict", /另一个存储计划正在执行，或这个计划已被取消、取代/],
    [403, "forbidden", /权限/],
  ] as const)("keeps a clear service refusal %s on the normal handling path", async (status, code, message) => {
    serve({ plan });
    const posts: string[] = [];
    let reads = 0;
    server.use(
      http.post("/api/v1/storage/plans/{planId}/execute", ({ request, response }) => {
        posts.push(pathOf(request));
        return response.untyped(HttpResponse.json(apiError(code), { status }));
      }),
      http.get("/api/v1/operations/{operationId}", ({ response }) => {
        reads++;
        return response(200).json({ ...plan, state: "succeeded" });
      }),
    );
    const user = userEvent.setup();
    renderSettings();
    const wizard = await confirmedWizard(user);
    await user.click(await wizard.findByRole("button", { name: "清除硬盘并创建数据卷" }));
    expect(await wizard.findByRole("alert")).toHaveTextContent(message);
    expect(wizard.getByText("已确认 · confirmed")).toBeVisible();
    expect(reads).toBe(0);
    expect(posts).toEqual([executePath]);
  });

  it.each(["before read", "during read", "before stop response"] as const)(
    "keeps the plan off the next desktop and starts no read after this one closes %s",
    async (when) => {
      serve({ plan });
      setSession(owner);
      let release = () => {};
      const hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      let posts = 0;
      let reads = 0;
      let postSignal: AbortSignal | undefined;
      let readSignal: AbortSignal | undefined;
      server.use(
        http.post("/api/v1/storage/plans/{planId}/execute", async ({ request, response }) => {
          posts++;
          postSignal = request.signal;
          if (when !== "during read") await hold;
          return when === "before stop response"
            ? response.untyped(HttpResponse.json(apiError("operation_needs_attention"), { status: 409 }))
            : HttpResponse.error();
        }),
        http.get("/api/v1/operations/{operationId}", async ({ request, response }) => {
          reads++;
          readSignal = request.signal;
          await hold;
          return response(200).json({ ...plan, state: "succeeded" });
        }),
      );
      const desktop = () => renderHook(() => useStoragePlan(useStoragePlanSlot()));
      const { result, unmount } = desktop();
      await act(async () => result.current.generate(["disk:spare"]));
      act(() => result.current.setPhrase(plan.confirmationPhrase!));
      await act(async () => result.current.confirm());
      expect(result.current.plan?.state).toBe("confirmed");
      let old: Promise<void> | undefined;
      act(() => {
        old = result.current.execute();
      });
      try {
        await waitFor(() => expect(posts).toBe(1));
        if (when === "during read") await waitFor(() => expect(reads).toBe(1));
        unmount();
        // The device goes on with what it was asked to change; only the read stops.
        if (when !== "during read") expect(postSignal?.aborted).toBe(false);
        else expect(readSignal?.aborted).toBe(true);
        const next = desktop();
        expect(next.result.current.plan).toBeUndefined();
        expect(next.result.current.awaitingReceipt).toBe(false);
        await act(async () => {
          release();
          await old;
        });
        expect(next.result.current.plan).toBeUndefined();
        expect(next.result.current.awaitingReceipt).toBe(false);
      } finally {
        release();
      }
      expect(posts).toBe(1);
      expect(reads).toBe(when === "during read" ? 1 : 0);
    },
  );

  it.each(["network", "gateway"])(
    "checks a retry's missing %s response before allowing another write",
    async (mode) => {
      setSession(owner);
      serve({ plan });
      let posts = 0;
      let reads = 0;
      server.use(
        http.post("/api/v1/storage/plans/{planId}/execute", ({ response }) => {
          posts++;
          return mode === "network" ? HttpResponse.error() : response.untyped(new HttpResponse(null, { status: 502 }));
        }),
        http.get("/api/v1/operations/{operationId}", () => {
          reads++;
          return HttpResponse.error();
        }),
      );
      const { result } = renderHook(() => useStoragePlan(useStoragePlanSlot()));
      act(() => result.current.resume({ ...plan, state: "needs_attention" }));
      await act(async () => result.current.execute());
      expect(result.current.awaitingReceipt).toBe(true);
      await act(async () => result.current.execute());
      expect(posts).toBe(1);
      expect(reads).toBe(1);
    },
  );

  it("keeps a slow read of one run from answering for the next", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    let release = () => {};
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      setSession(owner);
      const running = { ...plan, state: "running" as const, step: "mount" as const };
      const stopped = { ...plan, state: "needs_attention" as const, step: "mount" as const, failure: "first run" };
      serve({ plan });
      let reads = 0;
      let delivered = 0;
      server.use(
        http.post("/api/v1/storage/plans/{planId}/execute", ({ response }) => response(202).json(running)),
        http.get("/api/v1/operations/{operationId}", async ({ response }) => {
          reads++;
          if (reads === 1) await hold;
          delivered++;
          return response(200).json(reads > 1 ? running : stopped);
        }),
      );
      const { result } = renderHook(() => useStoragePlan(useStoragePlanSlot()));
      act(() => result.current.resume(running));
      await act(() => vi.advanceTimersByTimeAsync(1500));
      await waitFor(() => expect(reads).toBe(1));
      await act(() => vi.advanceTimersByTimeAsync(1500));
      expect(reads).toBe(1);
      await act(async () => release());
      await waitFor(() => expect(result.current.plan?.state).toBe("needs_attention"));
      expect(delivered).toBe(1);
      await act(async () => result.current.execute());
      expect(result.current.plan?.state).toBe("running");
      await act(() => vi.advanceTimersByTimeAsync(1500));
      await waitFor(() => expect(reads).toBe(2));
      expect(result.current.plan?.state).toBe("running");
    } finally {
      release();
      vi.useRealTimers();
    }
  });

  it("stops following a running plan once the desktop closes", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      setSession(owner);
      const running = { ...plan, state: "running" as const, step: "format" as const };
      const sent = serve({ operation: running });
      const { result, unmount } = renderHook(() => useStoragePlan(useStoragePlanSlot()));
      act(() => result.current.resume(running));
      await act(() => vi.advanceTimersByTimeAsync(1500));
      expect(sent.requests).toEqual([`GET ${operationPath}`]);
      unmount();
      await act(() => vi.advanceTimersByTimeAsync(6000));
      expect(sent.requests).toEqual([`GET ${operationPath}`]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["running", "unauthorized"] as const)(
    "replaces a held receipt read without polling, reposting or applying late %s",
    async (lateResult) => {
      serve({ plan });
      let release = () => {};
      let delivered = () => {};
      const hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      const wasDelivered = new Promise<void>((resolve) => {
        delivered = resolve;
      });
      const reads: string[] = [];
      const posts: string[] = [];
      let oldRead: AbortSignal | undefined;
      server.use(
        http.post("/api/v1/storage/plans/{planId}/execute", ({ request }) => {
          posts.push(pathOf(request));
          return HttpResponse.error();
        }),
        http.get("/api/v1/operations/{operationId}", async ({ request, response }) => {
          reads.push(pathOf(request));
          if (reads.length !== 1) return response(200).json({ ...plan, state: "succeeded" });
          oldRead = request.signal;
          await hold;
          delivered();
          return lateResult === "running"
            ? response(200).json({ ...plan, state: "running", step: "format" })
            : response.untyped(HttpResponse.json(apiError("unauthenticated"), { status: 401 }));
        }),
      );
      const sessionEnded = vi.fn();
      const unlisten = onSessionEnded(sessionEnded);
      const user = userEvent.setup();
      try {
        renderSettings();
        const wizard = await confirmedWizard(user);
        await user.click(await wizard.findByRole("button", { name: "清除硬盘并创建数据卷" }));
        await waitFor(() => expect(reads).toEqual([operationPath]));
        expect(await wizard.findByText("执行结果待确认")).toBeVisible();
        const refresh = screen.getByRole("button", { name: "刷新存储状态" });
        expect(refresh).toBeEnabled();
        await user.click(refresh);
        expect(await wizard.findByText("数据卷已创建")).toBeVisible();
        expect(oldRead?.aborted).toBe(true);
        await act(async () => {
          release();
          await wasDelivered;
        });
        expect(wizard.getByText("数据卷已创建")).toBeVisible();
        expect(wizard.queryByText("正在格式化，固态硬盘可能要几分钟…")).toBeNull();
        expect(sessionEnded).not.toHaveBeenCalled();
        expect(reads).toEqual([operationPath, operationPath]);
        expect(posts).toEqual([executePath]);
      } finally {
        release();
        unlisten();
      }
    },
  );

  it.each(["truncated", "empty", "incomplete", "wrong plan"] as const)(
    "reads only the same plan after an unreadable or untrusted accepted response: %s",
    async (receipt) => {
      const sent = serve({ plan });
      const posts: string[] = [];
      const reads: string[] = [];
      server.use(
        http.post("/api/v1/storage/plans/{planId}/execute", ({ request, response }) => {
          posts.push(pathOf(request));
          const headers = { "Content-Type": "application/json" };
          if (receipt === "truncated") {
            return response.untyped(new HttpResponse('{"id":', { status: 202, headers }));
          }
          if (receipt === "empty") return response.untyped(new HttpResponse(null, { status: 202, headers }));
          if (receipt === "incomplete") {
            return response.untyped(
              HttpResponse.json({ id: plan.id, kind: plan.kind, state: "succeeded" }, { status: 202 }),
            );
          }
          return response(202).json({ ...plan, id: "plan:unrelated", state: "running" });
        }),
        http.get("/api/v1/operations/{operationId}", ({ request, response }) => {
          reads.push(pathOf(request));
          return response(200).json({ ...plan, state: "succeeded" });
        }),
      );
      const user = userEvent.setup();
      renderSettings();
      const wizard = await confirmedWizard(user);
      await user.click(await wizard.findByRole("button", { name: "清除硬盘并创建数据卷" }));
      expect(await wizard.findByText("数据卷已创建")).toBeVisible();
      expect(wizard.queryByRole("button", { name: "清除硬盘并创建数据卷" })).toBeNull();
      expect(posts).toEqual([executePath]);
      expect(reads).toEqual([operationPath]);
      expect(sent.requests).toEqual(["POST /api/v1/storage/plans/plan%3Areceipt/confirm"]);
    },
  );

  it("does not display completion from an incomplete operation response", async () => {
    serve({ plan });
    let reads = 0;
    let posts = 0;
    server.use(
      http.post("/api/v1/storage/plans/{planId}/execute", () => {
        posts++;
        return HttpResponse.error();
      }),
      http.get("/api/v1/operations/{operationId}", ({ response }) => {
        reads++;
        return reads === 1
          ? response.untyped(HttpResponse.json({ id: plan.id, kind: plan.kind, state: "succeeded" }))
          : response(200).json({ ...plan, state: "succeeded" });
      }),
    );
    const user = userEvent.setup();
    renderSettings();
    const wizard = await confirmedWizard(user);
    await user.click(await wizard.findByRole("button", { name: "清除硬盘并创建数据卷" }));
    await waitFor(() => expectAwaitingReceipt(wizard));
    await user.click(screen.getByRole("button", { name: "刷新存储状态" }));
    expect(await wizard.findByText("数据卷已创建")).toBeVisible();
    expect(reads).toBe(2);
    expect(posts).toBe(1);
  });
});

describe("Avatars and nicknames", () => {
  // My account in the navigation shows the signed-in account as Settings has it.
  const myAccount = () => within(sections()).getByRole("button", { name: "我的账号" });

  // That the desktop's account button shows the nickname too is the desktop's test.
  it("lets a member choose a nickname that Settings shows instead of the account name", async () => {
    serve();
    const account = accountHandlers(alice);
    server.use(...account.handlers);
    const user = userEvent.setup();
    renderSettings(member);
    await openSection(user, "我的账号");
    const nickname = screen.getByRole("button", { name: /^昵称/ });
    expect(nickname.textContent).toContain("未设置");
    await user.click(nickname);
    const form = screen.getByRole("form", { name: "修改昵称" });
    await user.type(within(form).getByLabelText("昵称"), "一二三四五六七八九十一二三四五六七八九十一二三四五");
    await user.click(within(form).getByRole("button", { name: "保存昵称" }));
    expect(within(form).getByText("昵称最多 24 个字符")).toBeTruthy();
    expect(account.sent.profiles).toHaveLength(0);

    await user.clear(within(form).getByLabelText("昵称"));
    await user.type(within(form).getByLabelText("昵称"), "owner");
    await user.click(within(form).getByRole("button", { name: "保存昵称" }));
    expect(await within(form).findByText("这个名字已经是其他人的账号名或昵称，请换一个")).toBeTruthy();

    await user.clear(within(form).getByLabelText("昵称"));
    await user.type(within(form).getByLabelText("昵称"), " 小爱 ");
    await user.click(within(form).getByRole("button", { name: "保存昵称" }));
    expect(await screen.findByText("昵称已改为“小爱”。")).toBeTruthy();
    expect(account.sent.profiles.at(-1)).toEqual({ nickname: "小爱" });
    expect(screen.getByRole("heading", { name: "小爱" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^昵称/ }).textContent).toContain("小爱");
    expect(myAccount().textContent).toContain("小爱");
  });

  // That the desktop's account button shows the avatar too is the desktop's test.
  it("crops a picture from this computer into the avatar and can remove it again", async () => {
    const pictures = stubPictures({ width: 400, height: 320 });
    serve();
    const account = accountHandlers(alice);
    server.use(...account.handlers);
    const user = userEvent.setup();
    renderSettings(member);
    await openSection(user, "我的账号");
    await user.click(screen.getByRole("button", { name: "更换头像" }));
    const picker = screen.getByRole("dialog", { name: "更换头像" });
    expect(within(picker).getByRole("tab", { name: "本机图片" }).getAttribute("aria-selected")).toBe("true");
    await user.upload(
      within(picker).getByLabelText("从本机选择图片"),
      new File(["png"], "me.png", { type: "image/png" }),
    );

    expect((await within(picker).findByTestId("cropper")).getAttribute("data-image")).toBe("blob:me.png");
    expect(within(picker).getByRole("heading", { name: "调整头像" })).toBeTruthy();
    await user.click(within(picker).getByRole("button", { name: "保存头像" }));
    expect(await screen.findByText("头像已更新。")).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "更换头像" })).toBeNull();

    // The page sends the chosen square, drawn on white at no more than 512 px.
    expect(pictures.draw).toHaveBeenCalledWith(expect.anything(), 40, 0, 320, 320, 0, 0, 320, 320);
    expect(account.sent.avatars).toEqual([{ type: "image/jpeg", csrf: member.csrfToken, bytes: "jpeg" }]);
    expect(myAccount().querySelector("img")?.getAttribute("src")).toBe(
      "/api/v1/users/user%3Aalice/avatar?v=0123456789abcdef",
    );

    await user.click(screen.getByRole("button", { name: "移除头像" }));
    expect(await screen.findByText("已移除头像，现在显示文字头像。")).toBeTruthy();
    expect(account.sent.avatarRemovals).toBe(1);
    expect(myAccount().querySelector("img")).toBeNull();
    expect(myAccount().textContent).toContain("A");
  });

  it("keeps the newest avatar crop if an older pasted picture fails later", async () => {
    const pictures = stubPictures({ hold: true });
    serve();
    const account = accountHandlers(alice);
    server.use(...account.handlers);
    const user = userEvent.setup();
    renderSettings(member);
    await openSection(user, "我的账号");
    await user.click(screen.getByRole("button", { name: "更换头像" }));
    const picker = screen.getByRole("dialog", { name: "更换头像" });
    await user.upload(within(picker).getByLabelText("从本机选择图片"), pictures.file("older.png"));
    pictures.paste(picker, "newer.png");

    await pictures.complete("newer.png");
    expect(within(picker).getByTestId("cropper").getAttribute("data-image")).toBe("blob:newer.png");
    await pictures.complete("older.png", false);
    expect(within(picker).queryByRole("alert")).toBeNull();
    expect(within(picker).getByTestId("cropper").getAttribute("data-image")).toBe("blob:newer.png");
    expect(pictures.revoke.mock.calls).toEqual([["blob:older.png"]]);
    expect(account.sent.avatars).toHaveLength(0);

    await user.click(within(picker).getByRole("button", { name: "保存头像" }));
    expect(await screen.findByText("头像已更新。")).toBeTruthy();
    expect(pictures.draw).toHaveBeenCalledWith(
      expect.objectContaining({ src: "blob:newer.png" }),
      40,
      0,
      320,
      320,
      0,
      0,
      320,
      320,
    );
    expect(account.sent.avatars).toEqual([{ type: "image/jpeg", csrf: member.csrfToken, bytes: "jpeg" }]);
    expect(pictures.revoke.mock.calls).toEqual([["blob:older.png"], ["blob:newer.png"]]);
  });

  it("keeps an opening avatar on a tab change but retires it on a rejected new selection", async () => {
    const pictures = stubPictures({ hold: true });
    serve();
    const account = accountHandlers(alice);
    server.use(
      ...account.handlers,
      http.get("/api/v1/spaces", ({ response }) => response(200).json({ items: [] })),
    );
    const user = userEvent.setup();
    renderSettings(member);
    await openSection(user, "我的账号");
    await user.click(screen.getByRole("button", { name: "更换头像" }));
    const picker = screen.getByRole("dialog", { name: "更换头像" });
    await user.upload(within(picker).getByLabelText("从本机选择图片"), pictures.file("older.png"));

    await user.click(within(picker).getByRole("tab", { name: "NAS 文件" }));
    expect(within(picker).getByText("正在打开图片…")).toBeTruthy();
    expect(pictures.revoke).not.toHaveBeenCalled();
    await user.click(within(picker).getByRole("tab", { name: "本机图片" }));

    picker.focus();
    fireEvent.paste(picker, { clipboardData: { files: [], getData: () => "ordinary text" } });
    expect(within(picker).getByText("正在打开图片…")).toBeTruthy();
    expect(pictures.revoke).not.toHaveBeenCalled();

    const oversized = pictures.file("oversized.png");
    Object.defineProperty(oversized, "size", { value: 64 * 1024 * 1024 + 1 });
    pictures.paste(picker, oversized);
    await pictures.complete("older.png", false);
    expect(within(picker).getByRole("alert").textContent).toContain("64 MB 以内");
    expect(within(picker).queryByTestId("cropper")).toBeNull();
    expect(within(picker).queryByRole("button", { name: "保存头像" })).toBeNull();
    expect(account.sent.avatars).toHaveLength(0);
    expect(pictures.revoke.mock.calls).toEqual([["blob:older.png"]]);
  });

  it("picks the avatar from a picture on the NAS, but not from a space being viewed", async () => {
    stubPictures();
    const spaces: Space[] = [
      {
        id: "space:alice",
        kind: "private",
        name: "alice",
        ownerUserId: "user:alice",
        createdAt: "2026-10-07T10:00:00Z",
      },
      { id: "space:shared", kind: "shared", name: "Shared", createdAt: "2026-10-07T10:00:00Z" },
      {
        id: "space:bob",
        kind: "private",
        name: "bob",
        ownerUserId: "user:bob",
        createdAt: "2026-10-07T10:00:00Z",
        viewing: { grantId: "grant:1", expiresAt: "2026-10-08T10:00:00Z" },
      },
    ];
    const entry = (id: string, name: string, kind: FileEntry["kind"], sizeBytes: number): FileEntry => ({
      id,
      spaceId: "space:alice",
      name,
      kind,
      sizeBytes,
      modifiedAt: "2026-10-07T10:00:00Z",
    });
    const entries = [
      entry("file:trip", "海边.jpg", "file", 2048),
      entry("file:notes", "notes.txt", "file", 12),
      entry("dir:2026", "2026", "directory", 0),
    ];
    serve();
    server.use(
      http.get("/api/v1/spaces", ({ response }) => response(200).json({ items: spaces })),
      http.get("/api/v1/spaces/{spaceId}/entries", ({ params, response }) =>
        response(200).json({ items: entries.filter((item) => item.spaceId === params.spaceId) }),
      ),
    );
    const user = userEvent.setup();
    renderSettings(member);
    await openSection(user, "我的账号");
    await user.click(screen.getByRole("button", { name: "更换头像" }));
    const picker = screen.getByRole("dialog", { name: "更换头像" });
    await user.click(within(picker).getByRole("tab", { name: "NAS 文件" }));
    const spaceList = await within(picker).findByRole("group", { name: "空间" });
    expect(
      within(spaceList)
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual(["个人空间", "共享空间"]);
    expect(await within(picker).findByRole("button", { name: "2026" })).toBeTruthy();
    expect(within(picker).queryByText("notes.txt")).toBeNull();
    await user.click(within(picker).getByRole("button", { name: "选择 海边.jpg" }));
    expect((await within(picker).findByTestId("cropper")).getAttribute("data-image")).toBe(
      "/api/v1/files/file%3Atrip/content?disposition=inline",
    );
    await user.click(within(picker).getByRole("button", { name: "重新选择图片" }));
    expect(within(picker).getByRole("tab", { name: "NAS 文件" })).toBeTruthy();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "更换头像" })).toBeNull();
  });

  // The account notice that names the administrator by nickname is the desktop's test.
  it("shows other accounts by nickname and keeps the account name where it matters", async () => {
    serve();
    server.use(
      ...membersHandlers([owner.user, { ...alice, nickname: "小爱", avatarVersion: "feedface00000000" }]).handlers,
    );
    const user = userEvent.setup();
    renderSettings();
    await openSection(user, "用户与权限");
    const menu = await screen.findByRole("button", { name: "小爱（alice） 的更多操作" });
    const row = rowOf(menu);
    expect(within(row).getByText("小爱")).toBeTruthy();
    expect(within(row).getByText("alice")).toBeTruthy();
    expect(row.querySelector("img")?.getAttribute("src")).toBe("/api/v1/users/user%3Aalice/avatar?v=feedface00000000");
    await user.click(menu);
    await user.click(screen.getByRole("menuitem", { name: "重置密码…" }));
    expect(screen.getByRole("form", { name: "重置 小爱（alice） 的密码" })).toBeTruthy();
  });
});

// rowOf is an account's row in 用户与权限: the nearest element around the
// account's menu that also holds its avatar.
function rowOf(menu: HTMLElement): HTMLElement {
  for (let row = menu.parentElement; row; row = row.parentElement) if (row.querySelector("img")) return row;
  throw new Error("the menu is not in a row with an avatar");
}

describe("Settings confirmed member receipts", () => {
  const disabled = { ...alice, status: "disabled" as const };
  const pending = {
    ...disabled,
    deletion: {
      dueAt: "2026-12-16T10:00:00Z",
      personalSpace: "transfer" as const,
      library: "delete" as const,
      started: false,
    },
  };
  const carol = { ...alice, id: "user:new", username: "carol" };
  const unrelated = { ...alice, id: "user:bob", username: "bob" };
  const networkError = "网络连接中断，请检查网络后重试";
  const pendingLabel = /待删除 · .*删除/;
  const deletedToast = "已撤销删除 alice，账号仍为禁用。";
  const createdToast = "已添加成员 carol。";
  const rowMenu = (name: string) => screen.getByRole("button", { name: `${name} 的更多操作` });

  async function addCarol(user: ReturnType<typeof userEvent.setup>) {
    await user.click(screen.getByRole("button", { name: "添加成员" }));
    const form = screen.getByRole("form", { name: "添加成员" });
    await user.type(within(form).getByLabelText("账号"), "carol");
    await user.type(within(form).getByLabelText("初始密码"), "only synthetic fixture");
    await user.click(within(form).getByRole("button", { name: "创建成员" }));
  }

  async function keepAlice(user: ReturnType<typeof userEvent.setup>) {
    await user.click(rowMenu("alice"));
    expect(screen.queryByRole("menuitem", { name: "重新启用…" })).toBeNull();
    await user.click(screen.getByRole("menuitem", { name: "撤销删除…" }));
    await user.click(
      within(screen.getByRole("form", { name: "撤销删除 alice" })).getByRole("button", { name: "撤销删除" }),
    );
  }

  it.each(["failed", "healthy"] as const)(
    "shows the next step after a confirmed cancellation (%s readback)",
    async (mode) => {
      serve();
      const members = membersHandlers([owner.user, pending]);
      server.use(...members.handlers);
      server.use(
        http.untyped.get("/api/v1/users", () => {
          const cancelled = members.sent.cancelled.length > 0;
          if (cancelled && mode === "failed") return HttpResponse.error();
          return HttpResponse.json({ items: [owner.user, cancelled ? disabled : pending] });
        }),
      );
      const user = userEvent.setup();
      renderSettings();
      await openSection(user, "用户与权限");
      expect(await screen.findByText(pendingLabel)).toBeVisible();
      await keepAlice(user);
      expect(await screen.findByText(deletedToast)).toBeVisible();
      expect(members.sent.cancelled).toEqual(["/api/v1/users/user%3Aalice/deletion"]);
      if (mode === "failed") await screen.findByText(networkError);
      else await waitFor(() => expect(screen.queryByText(pendingLabel)).toBeNull());

      await user.click(rowMenu("alice"));
      expect(screen.getByRole("menuitem", { name: "重新启用…" })).toBeVisible();
      expect(screen.queryByRole("menuitem", { name: "撤销删除…" })).toBeNull();
      expect(screen.getByText("已禁用")).toBeVisible();
      expect(members.sent.enabled).toHaveLength(0);
    },
  );

  it.each(["failed", "healthy"] as const)("shows the returned newly created member (%s readback)", async (mode) => {
    serve();
    const members = membersHandlers([owner.user, alice]);
    server.use(...members.handlers);
    server.use(
      http.untyped.get("/api/v1/users", () => {
        const created = members.sent.created.length > 0;
        if (created && mode === "failed") return HttpResponse.error();
        return HttpResponse.json({
          items: created ? [owner.user, alice, { ...carol, nickname: "清单新昵称" }] : [owner.user, alice],
        });
      }),
    );
    const user = userEvent.setup();
    renderSettings();
    await openSection(user, "用户与权限");
    expect(await screen.findByRole("button", { name: "alice 的更多操作" })).toBeVisible();
    await addCarol(user);
    expect(await screen.findByText(createdToast)).toBeVisible();
    expect(members.sent.created).toHaveLength(1);
    if (mode === "failed") {
      await screen.findByText(networkError);
      expect(rowMenu("carol")).toBeVisible();
    } else {
      // A new complete list may update the receipt's fields.
      expect(await screen.findByText("清单新昵称")).toBeVisible();
      expect(screen.queryByRole("alert")).toBeNull();
    }
    expect(rowMenu("alice")).toBeVisible();
  });

  it.each(["cancel then create", "create then cancel"] as const)(
    "keeps both receipts across an older read (%s)",
    async (order) => {
      serve();
      const initial = [owner.user, pending, unrelated];
      const members = membersHandlers(initial);
      const earlier = deferred();
      let earlierSignal: AbortSignal | undefined;
      let earlierReturned = false;
      let reads = 0;
      server.use(...members.handlers);
      server.use(
        http.untyped.get("/api/v1/users", async ({ request }) => {
          if (++reads === 1) return HttpResponse.json({ items: initial });
          if (reads === 2) {
            earlierSignal = request.signal;
            await earlier.promise;
            earlierReturned = true;
            return HttpResponse.json({ items: initial });
          }
          return HttpResponse.error();
        }),
      );
      const user = userEvent.setup();
      renderSettings();
      await openSection(user, "用户与权限");
      await screen.findByText(pendingLabel);
      try {
        if (order === "cancel then create") await keepAlice(user);
        else await addCarol(user);
        await screen.findByText(order === "cancel then create" ? deletedToast : createdToast);
        await waitFor(() => expect(reads).toBe(2));
        if (order === "cancel then create") await addCarol(user);
        else await keepAlice(user);
        await screen.findByText(order === "cancel then create" ? createdToast : deletedToast);
        await screen.findByText(networkError);
        await act(async () => earlier.resolve());
        await waitFor(() => expect(earlierReturned).toBe(true));

        expect(reads).toBe(3);
        expect(members.sent.created).toHaveLength(1);
        expect(members.sent.cancelled).toHaveLength(1);
        expect(rowMenu("carol")).toBeVisible();
        expect(rowMenu("bob")).toBeVisible();
        expect(screen.queryByText(pendingLabel)).toBeNull();
        expect(earlierSignal?.aborted).toBe(true);
        expect(screen.getByText(networkError)).toBeVisible();
        await user.click(rowMenu("alice"));
        expect(screen.getByRole("menuitem", { name: "重新启用…" })).toBeVisible();
        expect(members.sent.enabled).toHaveLength(0);
      } finally {
        earlier.resolve();
      }
    },
  );

  it("keeps the account disabled until a separate enable is confirmed and read back", async () => {
    serve();
    const members = membersHandlers([owner.user, pending]);
    let reads = 0;
    server.use(...members.handlers);
    server.use(
      http.untyped.get("/api/v1/users", () => {
        reads++;
        if (members.sent.enabled.length) return HttpResponse.json({ items: [owner.user, alice] });
        if (members.sent.cancelled.length) return HttpResponse.error();
        return HttpResponse.json({ items: [owner.user, pending] });
      }),
    );
    const user = userEvent.setup();
    renderSettings();
    await openSection(user, "用户与权限");
    await screen.findByText(pendingLabel);
    await keepAlice(user);
    await screen.findByText(deletedToast);
    await screen.findByText(networkError);
    expect(screen.getByText("已禁用")).toBeVisible();
    expect(members.sent.enabled).toHaveLength(0);

    await user.click(rowMenu("alice"));
    await user.click(screen.getByRole("menuitem", { name: "重新启用…" }));
    const form = screen.getByRole("form", { name: "重新启用 alice" });
    expect(members.sent.enabled).toHaveLength(0);
    await user.click(within(form).getByRole("button", { name: "重新启用" }));
    expect(await screen.findByText("已重新启用 alice。")).toBeVisible();
    await waitFor(() => expect(screen.queryByText("已禁用")).toBeNull());
    expect(screen.queryByText(networkError)).toBeNull();
    expect(members.sent.cancelled).toHaveLength(1);
    expect(members.sent.enabled).toHaveLength(1);
    expect(reads).toBe(3);
  });

  it.each(["same identity", "different username", "different ID"] as const)(
    "keeps the latest account row when a create receipt arrives (%s)",
    async (identity) => {
      serve();
      const initial = [owner.user, pending];
      const members = membersHandlers(initial);
      const readback = deferred();
      const receipt = deferred();
      const latestAccount = {
        ...carol,
        id: identity === "different ID" ? "user:other-carol" : carol.id,
        username: identity === "different username" ? "dana" : carol.username,
        status: "disabled" as const,
        nickname: "已更新昵称",
      };
      let reads = 0;
      let creates = 0;
      server.use(...members.handlers);
      server.use(
        http.untyped.get("/api/v1/users", async () => {
          if (++reads === 1) return HttpResponse.json({ items: initial });
          if (reads === 2) {
            await readback.promise;
            return HttpResponse.json({ items: [owner.user, disabled, latestAccount] });
          }
          if (reads === 4) {
            return HttpResponse.json({ items: [owner.user, disabled, { ...carol, nickname: "已由清单核实" }] });
          }
          return HttpResponse.error();
        }),
        http.untyped.post("/api/v1/users", async () => {
          creates++;
          await receipt.promise;
          return HttpResponse.json(carol, { status: 201 });
        }),
      );
      const user = userEvent.setup();
      renderSettings();
      await openSection(user, "用户与权限");
      await screen.findByText(pendingLabel);
      try {
        await keepAlice(user);
        await screen.findByText(deletedToast);
        await waitFor(() => expect(reads).toBe(2));
        await addCarol(user);
        await waitFor(() => expect(creates).toBe(1));
        await act(async () => readback.resolve());
        expect(await screen.findByText("已更新昵称")).toBeVisible();
        await act(async () => receipt.resolve());
        if (identity === "same identity") {
          expect(await screen.findByText(createdToast)).toBeVisible();
        } else {
          expect(await screen.findByText(/未能核对成员是否已添加/)).toBeVisible();
          expect(screen.queryByText(createdToast)).toBeNull();
        }
        await screen.findByText(networkError);

        expect(screen.getAllByText("已更新昵称")).toHaveLength(1);
        expect(screen.queryByRole("button", { name: "carol 的更多操作" })).toBeNull();
        const label = `已更新昵称（${latestAccount.username}） 的更多操作`;
        await user.click(screen.getByRole("button", { name: label }));
        expect(
          within(screen.getByRole("menu", { name: label })).getByRole("menuitem", { name: "重新启用…" }),
        ).toBeVisible();
        expect(members.sent.enabled).toHaveLength(0);
        expect(reads).toBe(3);
        if (identity === "different ID") {
          await user.keyboard("{Escape}");
          await user.click(screen.getByRole("button", { name: "重新读取账号" }));
          expect(await screen.findByText("已由清单核实")).toBeVisible();
          expect(screen.queryByText("已更新昵称")).toBeNull();
          expect(screen.queryByText(networkError)).toBeNull();
          expect(reads).toBe(4);
        }
        expect(creates).toBe(1);
      } finally {
        readback.resolve();
        receipt.resolve();
      }
    },
  );

  it("does not clear a different deletion that the most recent list shows", async () => {
    serve();
    const initial = [owner.user, pending];
    const members = membersHandlers(initial);
    const readback = deferred();
    const receipt = deferred();
    const rescheduled = { ...pending, deletion: { ...pending.deletion, dueAt: "2027-01-20T10:00:00Z" } };
    let reads = 0;
    let cancelled = false;
    server.use(...members.handlers);
    server.use(
      http.untyped.get("/api/v1/users", async () => {
        if (++reads === 1) return HttpResponse.json({ items: initial });
        if (reads === 2) {
          await readback.promise;
          return HttpResponse.json({ items: [owner.user, rescheduled, carol] });
        }
        return HttpResponse.error();
      }),
      http.untyped.delete("/api/v1/users/:userId/deletion", async () => {
        cancelled = true;
        await receipt.promise;
        return new HttpResponse(null, { status: 204 });
      }),
    );
    const user = userEvent.setup();
    renderSettings();
    await openSection(user, "用户与权限");
    const oldLabel = (await screen.findByText(pendingLabel)).textContent;
    try {
      await addCarol(user);
      await screen.findByText(createdToast);
      await waitFor(() => expect(reads).toBe(2));
      await keepAlice(user);
      await waitFor(() => expect(cancelled).toBe(true));
      // The later list already knows about a new deletion planned after the one cancelled.
      await act(async () => readback.resolve());
      await waitFor(() => expect(screen.getByText(pendingLabel).textContent).not.toBe(oldLabel));
      const newLabel = screen.getByText(pendingLabel).textContent;
      await act(async () => receipt.resolve());
      await screen.findByText(deletedToast);
      await screen.findByText(networkError);
      expect(screen.getByText(pendingLabel).textContent).toBe(newLabel);
      expect(reads).toBe(3);
    } finally {
      readback.resolve();
      receipt.resolve();
    }
  });

  it.each([
    ["create", "network error"],
    ["cancel", "network error"],
    ["create", "unexpected status"],
    ["cancel", "unexpected status"],
  ] as const)("does not update the list or refresh on an unconfirmed %s (%s)", async (operation, failure) => {
    serve();
    let reads = 0;
    let writes = 0;
    const reject = () => {
      writes++;
      return failure === "network error" ? HttpResponse.error() : HttpResponse.json(carol, { status: 202 });
    };
    server.use(
      http.untyped.get("/api/v1/users", () => {
        reads++;
        return HttpResponse.json({ items: [owner.user, pending] });
      }),
      http.untyped.post("/api/v1/users", reject),
      http.untyped.delete("/api/v1/users/:userId/deletion", reject),
    );
    const user = userEvent.setup();
    renderSettings();
    await openSection(user, "用户与权限");
    await screen.findByText(pendingLabel);
    if (operation === "create") await addCarol(user);
    else await keepAlice(user);
    const form = screen.getByRole("form", { name: operation === "create" ? "添加成员" : "撤销删除 alice" });
    const error = failure === "network error" ? networkError : "服务返回的内容不完整，请稍后重试";
    expect(await within(form).findByText(error)).toBeVisible();
    expect(writes).toBe(1);
    expect(reads).toBe(1);
    expect(screen.queryByText(createdToast)).toBeNull();
    expect(screen.queryByText(deletedToast)).toBeNull();
    expect(screen.queryByRole("button", { name: "carol 的更多操作" })).toBeNull();
    expect(screen.getByText(pendingLabel)).toBeVisible();
  });

  it.each(["missing fields", "only username", "wrong role", "unexpected deletion"] as const)(
    "does not project an incomplete member confirmation (%s)",
    async (body) => {
      serve();
      const held = deferred();
      let reads = 0;
      let writes = 0;
      const received = {
        "missing fields": {},
        "only username": { username: "carol" },
        "wrong role": { ...carol, role: "admin" },
        "unexpected deletion": { ...carol, deletion: pending.deletion },
      }[body];
      server.use(
        http.untyped.get("/api/v1/users", async () => {
          if (++reads === 1) return HttpResponse.json({ items: [owner.user, alice] });
          await held.promise;
          return HttpResponse.json({ items: [owner.user, alice, carol] });
        }),
        http.untyped.post("/api/v1/users", () => {
          writes++;
          return HttpResponse.json(received, { status: 201 });
        }),
      );
      const user = userEvent.setup();
      renderSettings();
      await openSection(user, "用户与权限");
      await screen.findByRole("button", { name: "alice 的更多操作" });
      try {
        await addCarol(user);
        expect(
          await screen.findByText("收到服务回执，但未能核对成员是否已添加。请勿重复提交，可重新读取账号清单确认。"),
        ).toBeVisible();
        await waitFor(() => expect(reads).toBe(2));
        expect(screen.queryByRole("form", { name: "添加成员" })).toBeNull();
        expect(screen.queryByRole("button", { name: "carol 的更多操作" })).toBeNull();
        expect(screen.queryByText(/undefined/)).toBeNull();
        expect(screen.getByText("2 个")).toBeVisible();
        expect(writes).toBe(1);
        await act(async () => held.resolve());
        expect(await screen.findByRole("button", { name: "carol 的更多操作" })).toBeVisible();
        expect(screen.getByText("3 个")).toBeVisible();
        expect(writes).toBe(1);
      } finally {
        held.resolve();
      }
    },
  );

  it("keeps a renderable deletion snapshot when account status was read before the deletion", async () => {
    serve();
    let reads = 0;
    server.use(
      http.untyped.get("/api/v1/users", () => {
        reads++;
        return HttpResponse.json({ items: [owner.user, { ...pending, status: "active" }] });
      }),
    );
    const user = userEvent.setup();
    renderSettings();
    await openSection(user, "用户与权限");
    expect(await screen.findByText(pendingLabel)).toBeVisible();
    expect(screen.getByText("2 个")).toBeVisible();
    expect(screen.queryByText("服务返回的内容不完整，请稍后重试")).toBeNull();
    await user.click(rowMenu("alice"));
    expect(screen.getByRole("menuitem", { name: "撤销删除…" })).toBeVisible();
    expect(screen.queryByRole("menuitem", { name: "重新启用…" })).toBeNull();
    expect(reads).toBe(1);
    server.use(...membersHandlers([pending]).handlers);
    server.use(http.untyped.get("/api/v1/users", () => HttpResponse.error()));
    await user.click(screen.getByRole("menuitem", { name: "撤销删除…" }));
    await user.click(
      within(screen.getByRole("form", { name: "撤销删除 alice" })).getByRole("button", { name: "撤销删除" }),
    );
    await screen.findByText(networkError);
    expect(screen.queryByText(pendingLabel)).toBeNull();
    expect(screen.getByText("已禁用")).toBeVisible();
  });

  it("keeps the last read error visible until the new authoritative list succeeds", async () => {
    serve();
    const members = membersHandlers([owner.user, pending]);
    const held = deferred();
    let reads = 0;
    server.use(...members.handlers);
    server.use(
      http.untyped.get("/api/v1/users", async () => {
        if (++reads === 1) return HttpResponse.json({ items: [owner.user, pending] });
        if (reads === 2) return HttpResponse.error();
        await held.promise;
        return HttpResponse.json({ items: [owner.user, disabled, carol] });
      }),
    );
    const user = userEvent.setup();
    renderSettings();
    await openSection(user, "用户与权限");
    await screen.findByText(pendingLabel);
    try {
      await keepAlice(user);
      await screen.findByText(deletedToast);
      expect(await screen.findByText(networkError)).toBeVisible();
      await addCarol(user);
      await screen.findByText(createdToast);
      await waitFor(() => expect(reads).toBe(3));
      expect(await screen.findByRole("button", { name: "carol 的更多操作" })).toBeVisible();
      expect(screen.getByText(networkError)).toBeVisible();
      await act(async () => held.resolve());
      await waitFor(() => expect(screen.queryByText(networkError)).toBeNull());
    } finally {
      held.resolve();
    }
  });

  it.each(["missing items", "invalid row", "null", "duplicate ID"] as const)(
    "keeps the confirmed and previously read rows after a malformed authoritative list (%s)",
    async (body) => {
      serve();
      const members = membersHandlers([owner.user, alice]);
      const invalid = {
        "missing items": {},
        "invalid row": { items: [owner.user, { ...alice, status: 3 }] },
        null: null,
        "duplicate ID": { items: [owner.user, alice, { ...alice, username: "another" }] },
      }[body];
      let reads = 0;
      server.use(...members.handlers);
      server.use(
        http.untyped.get("/api/v1/users", () => {
          if (++reads === 1) return HttpResponse.json({ items: [owner.user, alice] });
          return HttpResponse.json(invalid);
        }),
      );
      const user = userEvent.setup();
      renderSettings();
      await openSection(user, "用户与权限");
      await screen.findByRole("button", { name: "alice 的更多操作" });
      await addCarol(user);
      await screen.findByText(createdToast);
      expect(await screen.findByText("服务返回的内容不完整，请稍后重试")).toBeVisible();
      expect(rowMenu("alice")).toBeVisible();
      expect(rowMenu("carol")).toBeVisible();
      expect(screen.getByText("3 个")).toBeVisible();
      expect(reads).toBe(2);
      expect(members.sent.created).toHaveLength(1);
    },
  );

  it("retries a failed first account read without submitting a write", async () => {
    serve();
    let reads = 0;
    const writes = vi.fn();
    const held = deferred();
    server.use(
      http.untyped.get("/api/v1/users", async () => {
        if (++reads === 1) return HttpResponse.error();
        await held.promise;
        return HttpResponse.json({ items: [owner.user, alice] });
      }),
      http.untyped.post("/api/v1/users", () => {
        writes();
        return HttpResponse.error();
      }),
    );
    const user = userEvent.setup();
    renderSettings();
    await openSection(user, "用户与权限");
    try {
      await screen.findByText(networkError);
      const retry = screen.getByRole("button", { name: "重新读取账号" });
      expect(screen.queryByText("正在读取账号…")).toBeNull();
      await user.click(retry);
      await waitFor(() => expect(reads).toBe(2));
      expect(retry).toBeDisabled();
      expect(screen.getByText("正在读取账号…")).toBeVisible();
      await act(async () => held.resolve());
      expect(await screen.findByRole("button", { name: "alice 的更多操作" })).toBeVisible();
      expect(screen.queryByRole("button", { name: "重新读取账号" })).toBeNull();
      expect(writes).not.toHaveBeenCalled();
    } finally {
      held.resolve();
    }
  });

  it("offers a read-only retry when an unconfirmed create and failed reads leave no account list", async () => {
    serve();
    let reads = 0;
    let writes = 0;
    server.use(
      http.untyped.get("/api/v1/users", () => {
        if (++reads < 3) return HttpResponse.error();
        return HttpResponse.json({ items: [owner.user, alice, carol] });
      }),
      http.untyped.post("/api/v1/users", () => {
        writes++;
        return HttpResponse.json({ id: carol.id }, { status: 201 });
      }),
    );
    const user = userEvent.setup();
    renderSettings();
    await openSection(user, "用户与权限");
    await screen.findByText(networkError);
    await addCarol(user);

    expect(await screen.findByText(/未能核对成员是否已添加/)).toBeVisible();
    await waitFor(() => expect(reads).toBe(2));
    const retry = screen.getByRole("button", { name: "重新读取账号" });
    await waitFor(() => expect(retry).toBeEnabled());
    expect(screen.queryByText("正在读取账号…")).toBeNull();
    expect(screen.queryByRole("button", { name: "carol 的更多操作" })).toBeNull();
    expect(screen.queryByText(/^\d+ 个$/)).toBeNull();

    await user.click(retry);
    expect(await screen.findByRole("button", { name: "carol 的更多操作" })).toBeVisible();
    expect(screen.queryByText(networkError)).toBeNull();
    expect(reads).toBe(3);
    expect(writes).toBe(1);
  });

  it("shows only the confirmed member until the first complete list can be retrieved", async () => {
    serve();
    const members = membersHandlers([owner.user, alice]);
    let reads = 0;
    server.use(...members.handlers);
    server.use(
      http.untyped.get("/api/v1/users", () => {
        if (++reads < 3) return HttpResponse.error();
        return HttpResponse.json({ items: [owner.user, alice, carol] });
      }),
    );
    const user = userEvent.setup();
    renderSettings();
    await openSection(user, "用户与权限");
    await screen.findByText(networkError);
    await addCarol(user);
    expect(await screen.findByText(createdToast)).toBeVisible();
    expect(await screen.findByText("carol", { exact: true })).toBeVisible();
    expect(screen.getByText("仅显示已确认添加的成员，完整账号清单尚未读取。")).toBeVisible();
    expect(screen.queryByRole("button", { name: "carol 的更多操作" })).toBeNull();
    expect(screen.queryByText(/^\d+ 个$/)).toBeNull();
    await waitFor(() => expect(reads).toBe(2));
    await screen.findByText(networkError);
    const retry = screen.getByRole("button", { name: "重新读取账号" });
    await waitFor(() => expect(retry).toBeEnabled());
    await user.click(retry);
    expect(await screen.findByRole("button", { name: "carol 的更多操作" })).toBeVisible();
    expect(rowMenu("alice")).toBeVisible();
    expect(screen.getByText("3 个")).toBeVisible();
    expect(screen.queryByText(networkError)).toBeNull();
    expect(reads).toBe(3);
    expect(members.sent.created).toHaveLength(1);
  });

  it("does not refresh or put a late receipt into a reopened settings window", async () => {
    serve();
    const late = deferred();
    let reads = 0;
    let sent = 0;
    let returned = false;
    server.use(
      http.untyped.get("/api/v1/users", () => {
        reads++;
        return HttpResponse.json({ items: [owner.user, alice] });
      }),
      http.untyped.post("/api/v1/users", async () => {
        sent++;
        await late.promise;
        returned = true;
        return HttpResponse.json(carol, { status: 201 });
      }),
    );
    const user = userEvent.setup();
    const settings = renderSettings();
    await openSection(user, "用户与权限");
    await screen.findByRole("button", { name: "alice 的更多操作" });
    try {
      await addCarol(user);
      await waitFor(() => expect(sent).toBe(1));
      settings.close();
      settings.reopen();
      await screen.findByRole("button", { name: "alice 的更多操作" });
      expect(reads).toBe(2);
      await act(async () => late.resolve());
      await waitFor(() => expect(returned).toBe(true));
      expect(screen.queryByText(createdToast)).toBeNull();
      expect(screen.queryByRole("button", { name: "carol 的更多操作" })).toBeNull();
      expect(reads).toBe(2);
    } finally {
      late.resolve();
    }
  });
});
