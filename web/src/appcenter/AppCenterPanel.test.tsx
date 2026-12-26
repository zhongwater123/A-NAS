import { onlineManager } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import type { AppJob } from "../api.generated";
import { deferred } from "../test/deferred";
import { session } from "../test/fixtures";
import { app, appsHandlers, job, memosPlan } from "../test/handlers/apps";
import { apiError, http, pathOf, server } from "../test/server";
import { AppCenterPanel } from "./AppCenterPanel";
import type { CatalogApp, InstallPlan } from "./api";
import * as appAPI from "./api";

// Navidrome as the current container agent plans it: the app identity reads
// Music through a-nas-users; a second service keeps its image's user.
const navidromePlan: InstallPlan = {
  ...memosPlan,
  appId: "navidrome",
  title: "Navidrome",
  project: "a-nas-navidrome",
  identity: { username: "app-navidrome", uid: 30004, gid: 30004 },
  services: [
    { service: "navidrome", runAs: "app", user: "30004:30004", groups: ["20000"], capDrop: ["ALL"], shared: "read" },
    { service: "cache", runAs: "image" },
  ],
  images: ["deluan/navidrome:0.61.2"],
  containers: ["navidrome"],
  mounts: [
    { hostPath: "/srv/a-nas/data/apps/navidrome/data", containerPath: "/data", kind: "appdata", readOnly: false },
    { hostPath: "/srv/a-nas/data/spaces/shared/Media/Music", containerPath: "/music", kind: "shared", readOnly: true },
  ],
};

// serve answers the App Center API from a list the test changes as the server
// would, and returns the installs and uninstalls it accepted. Like the server,
// it refuses a write without the session's CSRF token.
function serve(apps: () => CatalogApp[], onPost: (path: string) => AppJob = () => job(), plan = memosPlan) {
  const posts: string[] = [];
  const accept = (request: Request) => {
    if (request.headers.get("X-CSRF-Token") !== session().csrfToken) return undefined;
    posts.push(pathOf(request));
    return onPost(pathOf(request));
  };
  server.use(
    ...appsHandlers(apps, plan),
    http.post("/api/v1/apps/{appId}/install", ({ request, response }) => {
      const started = accept(request);
      return started ? response(202).json(started) : response(403).json(apiError("csrf_invalid"));
    }),
    http.post("/api/v1/apps/{appId}/uninstall", ({ request, response }) => {
      const started = accept(request);
      return started ? response(202).json(started) : response(403).json(apiError("csrf_invalid"));
    }),
  );
  return posts;
}

// The catalog the desktop's tests used: Memos and Navidrome, neither installed.
function catalog(memos: Partial<CatalogApp> = {}): CatalogApp[] {
  return [
    app("memos", { title: "Memos", tagline: "轻量笔记", category: "notes", webPort: 5230, ...memos }),
    app("navidrome", { title: "Navidrome", tagline: "音乐流媒体", category: "media", webPort: 4533 }),
  ];
}

// The panel polls; a visibility change asks it to read the list right away.
async function refresh() {
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
  });
}

beforeEach(() => {
  setSession(session({}, { expiresAt: "2026-10-12T22:00:00Z" }));
});

afterEach(() => {
  setSession();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("AppCenterPanel", () => {
  it("tries the NAS and retries a failed read even when the browser reports offline", async () => {
    const user = userEvent.setup();
    const wasOnline = onlineManager.isOnline();
    const onlineHint = vi.spyOn(window.navigator, "onLine", "get").mockReturnValue(false);
    onlineManager.setOnline(false);
    let reads = 0;
    server.use(
      http.get("/api/v1/apps", ({ response }) => {
        if (++reads === 1) return response(503).json(apiError("apps_unavailable"));
        return response(200).json({ dataSource: "simulated", apps: catalog() });
      }),
    );
    try {
      render(<AppCenterPanel />);
      const retry = await screen.findByRole("button", { name: "重新连接" });
      expect(reads).toBe(1);

      await user.click(retry);
      expect(await screen.findByRole("button", { name: "Memos，可安装" })).toBeTruthy();
      expect(reads).toBe(2);
      expect(onlineManager.isOnline()).toBe(false);
    } finally {
      onlineHint.mockRestore();
      onlineManager.setOnline(wasOnline);
    }
  });

  it("lets a slow install status read finish across multiple poll intervals", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let release = () => {};
    const slow = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reads: AbortSignal[] = [];
    server.use(
      http.get("/api/v1/apps", async ({ request, response }) => {
        reads.push(request.signal);
        if (reads.length === 1)
          return response(200).json({
            dataSource: "simulated",
            apps: [app("memos", { state: "installing", job: job() })],
          });
        await slow;
        return response(200).json({
          dataSource: "simulated",
          apps: [app("memos", { state: "installed", total: 1, running: 1 })],
        });
      }),
    );
    const { unmount } = render(<AppCenterPanel />);
    try {
      await screen.findByLabelText("有任务进行中");
      await act(async () => vi.advanceTimersByTimeAsync(1_500));
      await waitFor(() => expect(reads.length).toBeGreaterThanOrEqual(2));
      // A real container agent can need longer than the busy cadence.
      await act(async () => vi.advanceTimersByTimeAsync(4_500));
      await refresh();
      expect(reads).toHaveLength(2);
      expect(reads[1].aborted).toBe(false);
      release();
      expect(await screen.findByRole("button", { name: "Memos，已安装" })).toBeTruthy();
      expect(screen.queryByLabelText("有任务进行中")).toBeNull();
    } finally {
      release();
      unmount();
      vi.useRealTimers();
    }
  });

  it("gives up a status read that never answers, says so, and reads again", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const never = new Promise<void>(() => {});
    const reads: AbortSignal[] = [];
    server.use(
      http.get("/api/v1/apps", async ({ request, response }) => {
        reads.push(request.signal);
        if (reads.length === 2) await never;
        return response(200).json({
          dataSource: "simulated",
          apps: [
            reads.length === 1
              ? app("memos", { state: "installing", job: job() })
              : app("memos", { state: "installed", total: 1, running: 1 }),
          ],
        });
      }),
    );
    const interrupted = "连接中断，正在显示上次读取的应用状态";
    const { unmount } = render(<AppCenterPanel />);
    try {
      await screen.findByLabelText("有任务进行中");
      await act(async () => vi.advanceTimersByTimeAsync(1_500));
      await waitFor(() => expect(reads).toHaveLength(2));
      // The container agent may take 20 s: no poll and no return to the page ends the read before that.
      await act(async () => vi.advanceTimersByTimeAsync(25_000));
      await refresh();
      expect(reads).toHaveLength(2);
      expect(reads[1].aborted).toBe(false);
      expect(screen.queryByText(interrupted)).toBeNull();

      await act(async () => vi.advanceTimersByTimeAsync(5_000));
      expect(reads[1].aborted).toBe(true);
      expect(await screen.findByText(interrupted)).toBeTruthy();
      expect(screen.getByLabelText("有任务进行中")).toBeTruthy();
      await act(async () => vi.advanceTimersByTimeAsync(1_500));
      expect(await screen.findByRole("button", { name: "Memos，已安装" })).toBeTruthy();
      expect(screen.queryByText(interrupted)).toBeNull();
    } finally {
      unmount();
      vi.useRealTimers();
    }
  });

  it("pauses hidden polling, recovers on return, and stops reads when closed", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let visible = true;
    const visibility = vi
      .spyOn(document, "visibilityState", "get")
      .mockImplementation(() => (visible ? "visible" : "hidden"));
    const hidden = Object.getOwnPropertyDescriptor(document, "hidden")!;
    Object.defineProperty(document, "hidden", { configurable: true, get: () => !visible });
    let release = () => {};
    const slow = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reads: AbortSignal[] = [];
    server.use(
      http.get("/api/v1/apps", async ({ request, response }) => {
        reads.push(request.signal);
        if (reads.length === 2) return response(503).json(apiError("apps_unavailable"));
        if (reads.length === 4) await slow;
        return response(200).json({ dataSource: "simulated", apps: catalog() });
      }),
    );
    const { unmount } = render(<AppCenterPanel />);
    try {
      await screen.findByRole("button", { name: "Memos，可安装" });
      visible = false;
      await refresh();
      await act(async () => vi.advanceTimersByTimeAsync(25_000));
      expect(reads).toHaveLength(1);
      visible = true;
      await refresh();
      expect(await screen.findByText("连接中断，正在显示上次读取的应用状态")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Memos，可安装" })).toBeTruthy();
      await act(async () => vi.advanceTimersByTimeAsync(10_000));
      await waitFor(() => expect(screen.queryByText("连接中断，正在显示上次读取的应用状态")).toBeNull());
      expect(reads).toHaveLength(3);
      await act(async () => vi.advanceTimersByTimeAsync(10_000));
      await waitFor(() => expect(reads).toHaveLength(4));
      unmount();
      expect(reads[3].aborted).toBe(true);
      await act(async () => vi.advanceTimersByTimeAsync(30_000));
      expect(reads).toHaveLength(4);
    } finally {
      release();
      unmount();
      visibility.mockRestore();
      Object.defineProperty(document, "hidden", hidden);
      vi.useRealTimers();
    }
  });

  it("replaces a pre-install read after the server accepts the install", async () => {
    let memos = app("memos");
    const started = job();
    const posts = serve(
      () => [memos],
      () => {
        memos = { ...memos, state: "installing", job: started };
        return started;
      },
    );
    let release = () => {};
    const slow = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reads = 0;
    let oldSignal: AbortSignal | undefined;
    server.use(
      http.get("/api/v1/apps", async ({ request, response }) => {
        const current = memos;
        if (++reads === 2) {
          oldSignal = request.signal;
          await slow;
        }
        return response(200).json({ dataSource: "simulated", apps: [current] });
      }),
    );
    const user = userEvent.setup();
    render(<AppCenterPanel />);
    try {
      await user.click(await screen.findByRole("button", { name: "安装 Memos" }));
      const confirm = await screen.findByRole("button", { name: "确认安装" });
      await refresh();
      await waitFor(() => expect(oldSignal).toBeDefined());
      expect(oldSignal?.aborted).toBe(false);
      await user.click(confirm);
      const progress = await screen.findByRole("dialog", { name: "安装进度" });
      expect(await within(progress).findByText(/Memos/)).toBeTruthy();
      await waitFor(() => expect(oldSignal?.aborted).toBe(true));
      expect(posts).toEqual(["/api/v1/apps/memos/install"]);
      expect(screen.getByLabelText("有任务进行中")).toBeTruthy();
    } finally {
      release();
    }
  });

  it("browses A-NAS categories and ranks search matches by where they match", async () => {
    serve(() => [
      app("memos", { tagline: "轻量笔记", description: "也能同步到手机" }),
      app("navidrome", { category: "media", tagline: "音乐流媒体" }),
      app("syncthing", { category: "files", tagline: "去中心化文件同步" }),
    ]);
    const user = userEvent.setup();
    render(<AppCenterPanel />);

    const discover = await screen.findByRole("region", { name: "影音" });
    expect(within(discover).getByRole("button", { name: "Navidrome，可安装" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "笔记与知识" })).toBeTruthy();

    const nav = screen.getByRole("navigation", { name: "应用中心导航" });
    expect(within(nav).queryByRole("button", { name: /阅读/ })).toBeNull();
    await user.click(within(nav).getByRole("button", { name: /影音/ }));
    expect(screen.getByRole("heading", { name: "影音" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Memos/ })).toBeNull();

    await user.type(within(nav).getByRole("textbox", { name: "搜索应用" }), "同步");
    expect(screen.getByText("找到 2 个应用")).toBeTruthy();
    const results = screen.getAllByRole("button", { name: /，可安装$/ }).map((button) => button.textContent);
    expect(results).toEqual(["Syncthing", "Memos"]);

    await user.type(within(nav).getByRole("textbox", { name: "搜索应用" }), "zzz");
    expect(screen.getByText("没有匹配的应用")).toBeTruthy();
    await user.keyboard("{Escape}");
    expect((within(nav).getByRole("textbox", { name: "搜索应用" }) as HTMLInputElement).value).toBe("");
  });

  it("renders manifest Markdown without images and shows first-use notes", async () => {
    serve(() => [
      app("memos", {
        description: "**轻量**笔记，见[官网](https://usememos.com)。\n![截图](https://example.com/shot.png)",
        notes: "| 用户名 | 密码 |\n| --- | --- |\n| `admin` | `admin123` |",
        repo: "https://github.com/usememos/memos",
      }),
    ]);
    const user = userEvent.setup();
    render(<AppCenterPanel />);
    await user.click(await screen.findByRole("button", { name: "Memos，可安装" }));

    const notes = screen.getByRole("region", { name: "使用须知" });
    expect(await within(notes).findByRole("table")).toBeTruthy();
    expect(within(notes).getByText("admin123").tagName).toBe("CODE");
    expect(await screen.findByText("轻量")).toHaveProperty("tagName", "STRONG");
    expect(screen.getByRole("link", { name: "官网" }).getAttribute("target")).toBe("_blank");
    expect(screen.getByRole("link", { name: /源码/ }).getAttribute("href")).toBe("https://github.com/usememos/memos");
    // The description's image is dropped, not shown.
    expect(screen.queryByRole("img", { name: "截图" })).toBeNull();
    expect(document.querySelector('img[src="https://example.com/shot.png"]')).toBeNull();
  });

  it("shows notes written for A-NAS and keeps the manifest's own folded away", async () => {
    serve(() => [
      app("immich", {
        notes: "照片保存在**共享空间 › Gallery › immich**。\n\n## 手机备份\n\n服务器地址填 `http://<NAS 地址>:2283`。",
        upstreamNotes:
          "## 授权的媒体文件和数据\n1. 点击应用右上角的设置图标。\n2. 在 Volumes 部分映射您的相册存储位置。",
      }),
      app("memos", { notes: "默认账号 `admin`" }),
    ]);
    const user = userEvent.setup();
    render(<AppCenterPanel />);
    await user.click(await screen.findByRole("button", { name: "Immich，可安装" }));

    const notes = screen.getByRole("region", { name: "使用须知" });
    expect(await within(notes).findByText("共享空间 › Gallery › immich")).toHaveProperty("tagName", "STRONG");
    // Note headings sit below the section's own h3.
    expect(within(notes).getByRole("heading", { name: "手机备份" }).tagName).toBe("H4");
    const upstream = notes.querySelector("details")!;
    expect(upstream.open).toBe(false);
    expect(within(upstream).getByText("上游原始说明")).toBeTruthy();
    expect(within(upstream).getByText(/在 A-NAS 中不适用/)).toBeTruthy();
    expect(within(upstream).getByText(/右上角的设置图标/)).toBeTruthy();
    expect(within(notes).queryByText(/文件夹与端口以安装计划为准/)).toBeNull();

    // The detail's back button is named after the list it returns to.
    const nav = screen.getByRole("navigation", { name: "应用中心导航" });
    await user.click(screen.getAllByRole("button", { name: "发现" }).find((button) => !nav.contains(button))!);
    await user.click(await screen.findByRole("button", { name: "Memos，可安装" }));
    const memosNotes = screen.getByRole("region", { name: "使用须知" });
    expect(memosNotes.querySelector("details")).toBeNull();
    expect(within(memosNotes).getByText("来自应用的上游清单；文件夹与端口以安装计划为准。")).toBeTruthy();
  });

  it("says why an installed app's container is not running", async () => {
    serve(() => [
      app("n8n", {
        state: "installed",
        running: 0,
        total: 1,
        webPort: 5678,
        problems: [{ service: "n8n", state: "restarting", exitCode: 1 }],
      }),
    ]);
    const user = userEvent.setup();
    render(<AppCenterPanel onOpenDocker={() => undefined} />);
    await user.click(await screen.findByRole("button", { name: /^N8n/ }));
    const status = await screen.findByRole("region", { name: "运行状态" });
    expect(within(status).getByText("已安装 · 0/1 个容器运行中")).toBeTruthy();
    expect(within(status).getByRole("list", { name: "没有运行的容器" }).textContent).toContain(
      "容器 n8n 不断重启（退出码 1）",
    );
  });

  it("keeps a generated login hidden until asked, and copies it", async () => {
    const secret = "generated-for-this-nas";
    serve(() => [
      app("openlist", {
        state: "installed",
        running: 1,
        total: 1,
        credentials: [{ label: "管理员密码", username: "admin", secret }],
      }),
    ]);
    const copy = vi.fn(() => true);
    Object.defineProperty(document, "execCommand", { value: copy, configurable: true });
    const user = userEvent.setup();
    render(<AppCenterPanel />);
    await user.click(await screen.findByRole("button", { name: /^Openlist/ }));
    const logins = await screen.findByLabelText("登录信息");
    expect(within(logins).getByText("admin")).toBeTruthy();
    expect(logins.textContent).not.toContain(secret);

    await user.click(within(logins).getByRole("button", { name: "显示管理员密码" }));
    expect(within(logins).getByText(secret)).toBeTruthy();
    const copyButton = within(logins).getByRole("button", { name: "复制管理员密码" });
    await user.click(copyButton);
    expect(copy).toHaveBeenCalledWith("copy");
    expect(within(logins).getByRole("button", { name: "已复制" })).toBe(copyButton);
    expect(document.activeElement).toBe(copyButton);
    expect(logins.textContent).toContain("随机生成");
    Reflect.deleteProperty(document, "execCommand");
  });

  it("warns that an app installed before generated logins still uses the published one", async () => {
    serve(() => [
      app("photoprism", {
        state: "installed",
        running: 1,
        total: 1,
        credentials: [{ label: "管理员密码", username: "admin", secret: "published", upstream: true }],
      }),
    ]);
    const user = userEvent.setup();
    render(<AppCenterPanel />);
    await user.click(await screen.findByRole("button", { name: /^Photoprism/ }));
    const logins = await screen.findByLabelText("登录信息");
    expect(within(logins).getByText(/安装清单公开的默认密码/)).toBeTruthy();
    expect(logins.textContent).not.toContain("随机生成");
  });

  it("follows an install from its plan through progress to opening the app", async () => {
    let memos = app("memos", { webPort: 5230, notes: "默认账号 `admin`" });
    // The receipt and catalog show successive states of the same job.
    const started = job({ startedAt: "2026-10-12T09:00:00Z" });
    const posts = serve(
      () => [memos],
      () => {
        memos = { ...memos, state: "installing", job: { ...started, output: ["Pulling images"] } };
        return started;
      },
    );
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const user = userEvent.setup();
    render(<AppCenterPanel />);

    await user.click(await screen.findByRole("button", { name: "安装 Memos" }));
    const plan = await screen.findByRole("dialog", { name: "安装计划" });
    expect(await within(plan).findByText("/srv/a-nas/data/apps/memos/memos")).toBeTruthy();
    expect(within(plan).getByText("app-memos")).toBeTruthy();
    await user.click(within(plan).getByRole("button", { name: "确认安装" }));
    expect(posts).toEqual(["/api/v1/apps/memos/install"]);

    const progress = await screen.findByRole("dialog", { name: "安装进度" });
    expect(within(progress).getByText("正在安装 Memos")).toBeTruthy();
    await refresh();
    expect((await within(progress).findAllByText("Pulling images")).length).toBeGreaterThan(0);

    memos = {
      ...memos,
      state: "installed",
      running: 1,
      total: 1,
      job: { ...started, state: "succeeded", output: ["Started"] },
    };
    await refresh();
    const done = await screen.findByRole("dialog", { name: "安装完成" });
    expect(within(done).getByText("Memos 已安装")).toBeTruthy();
    expect(await within(done).findByText("admin")).toHaveProperty("tagName", "CODE");
    await user.click(within(done).getByRole("button", { name: "打开 Memos" }));
    expect(open).toHaveBeenCalledWith(
      expect.stringMatching(/^http:\/\/[^/]+:5230\/$/),
      "_blank",
      "noopener,noreferrer",
    );
    expect(screen.queryByRole("dialog", { name: "安装完成" })).toBeNull();
    expect(screen.getByText(/已安装 · 1\/1 个容器运行中/)).toBeTruthy();
    expect(posts).toEqual(["/api/v1/apps/memos/install"]);
  });

  it.each([
    ["installing", "running", "安装进度", "正在安装 Memos"],
    ["installed", "succeeded", "安装完成", "Memos 已安装"],
    ["available", "failed", "安装失败", "fixture image pull failed"],
  ] as const)("uses visible install status after a lost receipt (%s)", async (state, jobState, label, detail) => {
    const previous = job({ state: "failed", startedAt: "2026-10-12T08:00:00Z", error: "older failure" });
    const observed = job({
      state: jobState,
      startedAt: "2026-10-12T09:00:00Z",
      error: jobState === "failed" ? detail : undefined,
    });
    const posts = vi.fn();
    const reads = vi.fn();
    let memos = app("memos", { job: previous });
    server.use(
      ...appsHandlers(() => {
        reads(memos.state);
        return [memos];
      }),
      http.post("/api/v1/apps/{appId}/install", async ({ request }) => {
        posts(pathOf(request), await request.json());
        memos = {
          ...memos,
          state,
          job: observed,
          running: Number(state === "installed"),
          total: Number(state === "installed"),
        };
        return HttpResponse.error();
      }),
    );
    const user = userEvent.setup();
    render(<AppCenterPanel />);
    await user.click(await screen.findByRole("button", { name: "安装 Memos" }));
    const review = await screen.findByRole("dialog", { name: "安装计划" });
    await within(review).findByText("app-memos");
    await user.click(within(review).getByRole("button", { name: "确认安装" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "正在提交…" })).toBeNull());

    // An ordinary list read definitely sees the accepted job, even if POST supplied no response.
    await refresh();
    await waitFor(() => expect(reads).toHaveBeenLastCalledWith(state));
    const sheet = await screen.findByRole("dialog", { name: label });
    expect(within(sheet).getAllByText(detail)[0]).toBeVisible();
    expect(within(sheet).queryByText("older failure")).toBeNull();
    expect(within(sheet).getByText("未收到安装回执，以下是应用的当前状态。")).toBeVisible();
    expect(within(sheet).queryByRole("button", { name: "确认安装" })).toBeNull();
    expect(posts).toHaveBeenCalledExactlyOnceWith("/api/v1/apps/memos/install", { digest: memosPlan.digest });
  });

  it.each([
    "truncated",
    "empty",
    "wrong action",
    "wrong app",
    "invalid start",
    "invalid calendar date",
    "non-server start",
    "unexpected 200",
    "truncated 200",
    "unexpected 204",
  ] as const)("checks install status on an unusable positive receipt (%s)", async (kind) => {
    const previous = job({ state: "failed", startedAt: "2026-10-12T08:00:00Z", error: "older failure" });
    const observed = job({ state: "succeeded", startedAt: "2026-10-12T09:00:00Z" });
    let memos = app("memos", { job: previous });
    const posts = vi.fn();
    const reads = vi.fn();
    server.use(
      ...appsHandlers(() => {
        reads(memos.state);
        return [memos];
      }),
      http.post("/api/v1/apps/{appId}/install", async ({ request, response }) => {
        posts(pathOf(request), await request.json());
        if (kind === "truncated") {
          return response.untyped(
            new HttpResponse('{"appId":', { status: 202, headers: { "Content-Type": "application/json" } }),
          );
        }
        if (kind === "empty") return response.untyped(new HttpResponse(null, { status: 202 }));
        if (kind === "unexpected 200") return response.untyped(HttpResponse.json(observed, { status: 200 }));
        if (kind === "truncated 200") {
          return response.untyped(
            new HttpResponse('{"appId":', { status: 200, headers: { "Content-Type": "application/json" } }),
          );
        }
        if (kind === "unexpected 204") return response.untyped(new HttpResponse(null, { status: 204 }));
        const unusable = {
          "wrong action": { ...observed, action: "uninstall" },
          "wrong app": { ...observed, appId: "navidrome" },
          "invalid calendar date": { ...observed, startedAt: "2026-02-30T09:00:00Z" },
          "invalid start": { ...observed, startedAt: "invalid" },
          "non-server start": { ...observed, startedAt: "1" },
        }[kind];
        return response.untyped(HttpResponse.json(unusable, { status: 202 }));
      }),
    );
    const user = userEvent.setup();
    render(<AppCenterPanel />);
    await user.click(await screen.findByRole("button", { name: "安装 Memos" }));
    const review = await screen.findByRole("dialog", { name: "安装计划" });
    await within(review).findByText("app-memos");
    const beforeInstall = reads.mock.calls.length;
    await user.click(within(review).getByRole("button", { name: "确认安装" }));

    const unknown = await screen.findByRole("dialog", { name: "安装状态未确认" });
    expect(within(unknown).queryByRole("button", { name: "确认安装" })).toBeNull();
    expect(within(unknown).queryByText("older failure")).toBeNull();
    await waitFor(() => expect(reads.mock.calls.length).toBeGreaterThan(beforeInstall));
    expect(reads).toHaveBeenLastCalledWith("available");
    expect(screen.getByRole("dialog", { name: "安装状态未确认" })).toBe(unknown);
    memos = { ...memos, state: "installed", job: observed, running: 1, total: 1 };
    await user.click(within(unknown).getByRole("button", { name: "刷新安装状态" }));
    const done = await screen.findByRole("dialog", { name: "安装完成" });
    expect(within(done).getByText("未收到安装回执，以下是应用的当前状态。")).toBeVisible();
    expect(reads).toHaveBeenLastCalledWith("installed");
    expect(posts).toHaveBeenCalledExactlyOnceWith("/api/v1/apps/memos/install", { digest: memosPlan.digest });
  });

  it("accepts a validated 202 job with a server timestamp using nanoseconds and an offset", async () => {
    const posts = serve(
      () => catalog(),
      () =>
        job({
          state: "running",
          startedAt: "2026-10-12T17:00:00.123456789+08:00",
        }),
    );
    const user = userEvent.setup();
    render(<AppCenterPanel />);
    await user.click(await screen.findByRole("button", { name: "安装 Memos" }));
    const plan = await screen.findByRole("dialog", { name: "安装计划" });
    await within(plan).findByText("app-memos");
    await user.click(within(plan).getByRole("button", { name: "确认安装" }));
    const progress = await screen.findByRole("dialog", { name: "安装进度" });
    expect(within(progress).queryByRole("note")).toBeNull();
    expect(screen.queryByRole("dialog", { name: "安装状态未确认" })).toBeNull();
    expect(posts).toEqual(["/api/v1/apps/memos/install"]);
  });

  it("keeps a lost install receipt unconfirmed through unsupported observations and follows normal polling", async () => {
    const previous = job({ state: "failed", startedAt: "2026-10-12T09:00:00Z" });
    const newer = job({ state: "succeeded", startedAt: "2026-10-12T10:00:00Z" });
    let memos = app("memos", { job: previous });
    let navidrome = app("navidrome");
    let offline = false;
    const posts = vi.fn();
    server.use(
      http.get("/api/v1/apps", ({ response }) =>
        offline
          ? response(503).json(apiError("apps_unavailable"))
          : response(200).json({ dataSource: "simulated", apps: [memos, navidrome] }),
      ),
      http.post("/api/v1/apps/{appId}/install", () => {
        posts();
        offline = true;
        return HttpResponse.error();
      }),
      ...appsHandlers(() => [memos, navidrome]),
    );
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { unmount } = render(<AppCenterPanel />);
    const user = userEvent.setup();
    try {
      await user.click(await screen.findByRole("button", { name: "安装 Memos" }));
      const review = screen.getByRole("dialog", { name: "安装计划" });
      await within(review).findByText("app-memos");
      await user.click(within(review).getByRole("button", { name: "确认安装" }));
      const unknown = await screen.findByRole("dialog", { name: "安装状态未确认" });
      expect(await within(unknown).findByText("连接中断，正在显示上次读取的应用状态")).toBeVisible();
      expect(within(unknown).getByRole("alert")).toHaveTextContent("未收到安装回执");
      expect(within(unknown).getByRole("button", { name: "关闭" })).toBeEnabled();

      offline = false;
      navidrome = { ...navidrome, state: "installed", job: { ...newer, appId: "navidrome" } };
      const withoutEvidence: Array<[string, Partial<CatalogApp>]> = [
        ["unchanged job", { job: previous }],
        ["earlier job returned late", { job: { ...previous, startedAt: "2026-10-12T08:00:00Z" } }],
        ["same-second state change", { state: "installed", job: { ...previous, state: "succeeded" } }],
        [
          "same second with fraction and offset",
          {
            state: "installed",
            job: { ...previous, state: "succeeded", startedAt: "2026-10-12T17:00:00.123456789+08:00" },
          },
        ],
        ["another app's job", { state: "installed", job: { ...newer, appId: navidrome.id } }],
        ["another operation", { job: { ...newer, action: "uninstall", state: "failed" } }],
        ["no job", { state: "installed" }],
        ["inconsistent states", { job: newer }],
      ];
      for (const [title, snapshot] of withoutEvidence) {
        memos = app("memos", { ...snapshot, tagline: title, description: "synthetic description" });
        await user.click(within(unknown).getByRole("button", { name: "刷新安装状态" }));
        // Wait for this exact list snapshot to paint behind the sheet.
        expect(await screen.findByText(title)).toBeVisible();
        expect(screen.getByRole("dialog", { name: "安装状态未确认" })).toBe(unknown);
        expect(within(unknown).queryByRole("button", { name: "确认安装" })).toBeNull();
      }

      memos = { ...memos, state: "installing", job: { ...newer, state: "running", output: ["fixture pull"] } };
      await act(async () => vi.advanceTimersByTimeAsync(10_000));
      const progress = await screen.findByRole("dialog", { name: "安装进度" });
      expect(within(progress).getByText("正在安装 Memos")).toBeVisible();

      memos = { ...memos, state: "installed", job: newer, running: 1, total: 1 };
      await act(async () => vi.advanceTimersByTimeAsync(1_500));
      expect(await screen.findByRole("dialog", { name: "安装完成" })).toBeVisible();
      expect(posts).toHaveBeenCalledOnce();
    } finally {
      unmount();
      vi.useRealTimers();
    }
  });

  it("does not mix a lost install receipt with another app opened during a pending refresh", async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let posted = false;
    const readAfterPost = vi.fn();
    const posts = vi.fn();
    server.use(
      http.get("/api/v1/apps", async ({ response }) => {
        if (!posted) return response(200).json({ dataSource: "simulated", apps: catalog() });
        readAfterPost();
        await held;
        const apps = [
          app("memos", { state: "installed", job: job({ state: "succeeded" }) }),
          app("navidrome", { tagline: "verified late list response", description: "synthetic description" }),
        ];
        return response(200).json({ dataSource: "simulated", apps });
      }),
      http.get("/api/v1/apps/{appId}/plan", ({ params, response }) =>
        response(200).json(params.appId === "navidrome" ? navidromePlan : memosPlan),
      ),
      http.post("/api/v1/apps/{appId}/install", ({ params }) => {
        posts(params.appId);
        posted = true;
        return HttpResponse.error();
      }),
    );
    const user = userEvent.setup();
    render(<AppCenterPanel />);
    try {
      await user.click(await screen.findByRole("button", { name: "安装 Memos" }));
      const memosReview = screen.getByRole("dialog", { name: "安装计划" });
      await within(memosReview).findByText("app-memos");
      await user.click(within(memosReview).getByRole("button", { name: "确认安装" }));
      const unknown = await screen.findByRole("dialog", { name: "安装状态未确认" });
      await waitFor(() => expect(readAfterPost).toHaveBeenCalled());
      await user.click(within(unknown).getByRole("button", { name: "关闭" }));

      const nav = screen.getByRole("navigation", { name: "应用中心导航" });
      await user.click(within(nav).getByRole("button", { name: "发现" }));
      await user.click(screen.getByRole("button", { name: "安装 Navidrome" }));
      const otherReview = screen.getByRole("dialog", { name: "安装计划" });
      await within(otherReview).findByText("app-navidrome");
      release();
      expect(await screen.findByText("verified late list response")).toBeVisible();
      expect(within(otherReview).getByRole("heading", { name: "安装 Navidrome" })).toBeVisible();
      expect(within(otherReview).getByRole("button", { name: "确认安装" })).toBeEnabled();
      expect(posts).toHaveBeenCalledExactlyOnceWith("memos");
    } finally {
      release();
    }
  });

  it.each(["lost", "accepted"])(
    "does not refresh a closed App Center after a late %s install receipt",
    async (receipt) => {
      let release = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const reads = vi.fn();
      const reached = vi.fn();
      const install = vi.spyOn(appAPI, "installApp");
      server.use(
        ...appsHandlers(() => {
          reads();
          return catalog();
        }),
        http.post("/api/v1/apps/{appId}/install", async () => {
          reached();
          await held;
          return receipt === "lost" ? HttpResponse.error() : HttpResponse.json(job(), { status: 202 });
        }),
      );
      const user = userEvent.setup();
      const { unmount } = render(<AppCenterPanel />);
      try {
        await user.click(await screen.findByRole("button", { name: "安装 Memos" }));
        const review = screen.getByRole("dialog", { name: "安装计划" });
        await within(review).findByText("app-memos");
        await user.click(within(review).getByRole("button", { name: "确认安装" }));
        await waitFor(() => expect(reached).toHaveBeenCalledOnce());
        unmount();
        await act(async () => {
          release();
          if (receipt === "accepted") await install.mock.results[0]?.value;
          else await expect(install.mock.results[0]?.value).rejects.toMatchObject({ code: "network_error", status: 0 });
        });
        expect(reads).toHaveBeenCalledOnce();
      } finally {
        release();
        unmount();
      }
    },
  );

  it("asks for a new plan after a definite rejection", async () => {
    const nextPlan = { ...memosPlan, digest: "e".repeat(64) };
    const planReads = vi.fn();
    const posts = vi.fn();
    let currentPlan = memosPlan;
    server.use(
      http.get("/api/v1/apps/{appId}/plan", ({ response }) => {
        planReads(currentPlan.digest);
        return response(200).json(currentPlan);
      }),
      http.post("/api/v1/apps/{appId}/install", ({ response }) => {
        posts();
        currentPlan = nextPlan;
        return response(409).json(apiError("plan_changed"));
      }),
      ...appsHandlers(() => catalog()),
    );
    const user = userEvent.setup();
    render(<AppCenterPanel />);
    await user.click(await screen.findByRole("button", { name: "安装 Memos" }));
    const review = screen.getByRole("dialog", { name: "安装计划" });
    await within(review).findByText("app-memos");
    await user.click(within(review).getByRole("button", { name: "确认安装" }));
    expect(await within(review).findByRole("alert")).toHaveTextContent("应用清单已变化，请重新确认安装计划");
    expect(await within(review).findByText("计划摘要 eeeeeeeeeeee")).toBeVisible();
    expect(planReads.mock.calls).toEqual([[memosPlan.digest], [nextPlan.digest]]);
    expect(within(review).getByRole("button", { name: "确认安装" })).toBeEnabled();
    expect(posts).toHaveBeenCalledOnce();
  });

  it.each([502, 503] as const)("checks what the agent started after a %s reply", async (status) => {
    const posts = vi.fn();
    let memos = app("memos");
    server.use(
      http.post("/api/v1/apps/{appId}/install", ({ response }) => {
        posts();
        memos = app("memos", { state: "installing", job: job() });
        return response(status).json(apiError(status === 503 ? "apps_unavailable" : "app_engine_error"));
      }),
      ...appsHandlers(() => [memos]),
    );
    const user = userEvent.setup();
    render(<AppCenterPanel />);
    await user.click(await screen.findByRole("button", { name: "安装 Memos" }));
    const review = screen.getByRole("dialog", { name: "安装计划" });
    await within(review).findByText("app-memos");
    await user.click(within(review).getByRole("button", { name: "确认安装" }));
    const progress = await screen.findByRole("dialog", { name: "安装进度" });
    expect(within(progress).getByRole("note")).toHaveTextContent("未收到安装回执");
    expect(within(progress).queryByRole("button", { name: "确认安装" })).toBeNull();
    expect(posts).toHaveBeenCalledOnce();
  });

  it("lets the owner check status after the install POST stalls", async () => {
    const posts = vi.fn();
    const held = deferred();
    server.use(
      ...appsHandlers(() => catalog()),
      http.post("/api/v1/apps/{appId}/install", async ({ response }) => {
        posts();
        await held.promise;
        return response(202).json(job());
      }),
    );
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const { unmount } = render(<AppCenterPanel />);
    try {
      await user.click(await screen.findByRole("button", { name: "安装 Memos" }));
      const review = screen.getByRole("dialog", { name: "安装计划" });
      await within(review).findByText("app-memos");
      await user.click(within(review).getByRole("button", { name: "确认安装" }));
      await waitFor(() => expect(posts).toHaveBeenCalledOnce());
      await act(async () => vi.advanceTimersByTimeAsync(120_000));
      const unknown = await screen.findByRole("dialog", { name: "安装状态未确认" });
      expect(within(unknown).getByRole("button", { name: "关闭" })).toBeEnabled();
      await user.click(within(unknown).getByRole("button", { name: "刷新安装状态" }));
      expect(posts).toHaveBeenCalledOnce();
    } finally {
      unmount();
      held.resolve();
      vi.useRealTimers();
    }
  });

  // Moved from the desktop's tests, where the App Center opened from its icon.
  it("installs an app after confirming its plan, sending the plan's digest", async () => {
    const installs: unknown[] = [];
    let installed = false;
    server.use(
      ...appsHandlers(() =>
        catalog(
          installed
            ? {
                state: "installed",
                running: 1,
                total: 1,
                job: job({
                  state: "succeeded",
                  startedAt: "2026-10-07T00:00:00Z",
                  output: ["Container memos  Started"],
                }),
              }
            : {},
        ),
      ),
      http.post("/api/v1/apps/{appId}/install", async ({ request, response }) => {
        installs.push({ path: pathOf(request), body: await request.json() });
        installed = true;
        return response(202).json(job({ startedAt: "2026-10-07T00:00:00Z" }));
      }),
    );
    const user = userEvent.setup();
    render(<AppCenterPanel />);

    await user.click(await screen.findByRole("button", { name: "安装 Memos" }));
    const plan = await screen.findByRole("dialog", { name: "安装计划" });
    expect(await within(plan).findByText("neosmemo/memos:0.28.0")).toBeTruthy();
    expect(within(plan).getByText("5230/tcp")).toBeTruthy();
    expect(within(plan).getByText("/srv/a-nas/data/apps/memos/memos")).toBeTruthy();
    expect(within(plan).getByText("app-memos")).toBeTruthy();
    expect(within(plan).getByText(/只访问自己的应用数据/)).toBeTruthy();
    expect(within(plan).getByText("使用 Docker 默认网桥，不新建网络")).toBeTruthy();
    expect(installs).toHaveLength(0);

    await user.click(within(plan).getByRole("button", { name: "确认安装" }));
    expect(installs).toEqual([{ path: "/api/v1/apps/memos/install", body: { digest: memosPlan.digest } }]);
    expect(await screen.findByText("Memos 已安装")).toBeTruthy();
    expect(screen.getByText(/已安装 · 1\/1 个容器运行中/)).toBeTruthy();
    expect(screen.getByText(/Container memos\s+Started/)).toBeTruthy();
  });

  it("returns focus to the install button when the plan is dismissed", async () => {
    serve(() => [app("memos")]);
    const user = userEvent.setup();
    render(<AppCenterPanel />);
    await user.click(await screen.findByRole("button", { name: "Memos，可安装" }));
    const install = screen.getByRole("button", { name: "安装" });
    await user.click(install);
    await screen.findByRole("dialog", { name: "安装计划" });
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "安装计划" })).toBeNull());
    expect(document.activeElement).toBe(install);
  });

  it("shows why the last install failed and plans again", async () => {
    serve(() => [
      app("memos", {
        job: job({ state: "failed", error: "pull access denied", output: ["Error response from daemon"] }),
      }),
    ]);
    const user = userEvent.setup();
    render(<AppCenterPanel />);

    expect(await screen.findByText("上次安装失败")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Memos，安装失败" }));
    const failed = screen.getByRole("region", { name: "安装失败" });
    expect(within(failed).getByText("pull access denied")).toBeTruthy();
    expect(within(failed).getByText("Error response from daemon")).toBeTruthy();
    await user.click(within(failed).getByRole("button", { name: "重新安装" }));
    expect(await screen.findByRole("dialog", { name: "安装计划" })).toBeTruthy();
  });

  it("does not refetch after a late uninstall receipt reaches a closed window", async () => {
    const held = deferred();
    const reads = vi.fn();
    const uninstall = vi.spyOn(appAPI, "uninstallApp");
    server.use(
      ...appsHandlers(() => {
        reads();
        return [app("memos", { state: "failed", job: job({ action: "uninstall", state: "failed" }) })];
      }),
      http.post("/api/v1/apps/{appId}/uninstall", async ({ response }) => {
        await held.promise;
        return response(202).json(job({ action: "uninstall" }));
      }),
    );
    const user = userEvent.setup();
    const { unmount } = render(<AppCenterPanel />);
    try {
      await user.click(await screen.findByRole("button", { name: "Memos，卸载未完成" }));
      await user.click(screen.getByRole("button", { name: "重试卸载" }));
      await user.click(screen.getByRole("button", { name: "确认卸载" }));
      expect(uninstall).toHaveBeenCalledOnce();
      unmount();
      await act(async () => {
        held.resolve();
        await uninstall.mock.results[0]?.value;
      });
      expect(reads).toHaveBeenCalledOnce();
    } finally {
      held.resolve();
    }
  });

  it("retries an incomplete uninstall after its containers have gone", async () => {
    let memos = app("memos", {
      state: "failed",
      total: 0,
      running: 0,
      job: job({ action: "uninstall", state: "failed", error: "镜像清理失败" }),
    });
    const posts = serve(
      () => [memos],
      () => {
        const pending = job({ action: "uninstall" });
        memos = { ...memos, state: "uninstalling", job: pending };
        return pending;
      },
    );
    const user = userEvent.setup();
    render(<AppCenterPanel />);
    await user.click(await screen.findByRole("button", { name: "Memos，卸载未完成" }));
    const failed = screen.getByRole("region", { name: "卸载未完成" });
    expect(within(failed).getByText("镜像清理失败")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "安装失败" })).toBeNull();
    await user.click(within(failed).getByRole("button", { name: "重试卸载" }));
    const confirm = screen.getByRole("dialog", { name: "确认卸载Memos" });
    await user.click(within(confirm).getByRole("button", { name: "确认卸载" }));
    expect(posts).toEqual(["/api/v1/apps/memos/uninstall"]);
    expect(await screen.findByRole("region", { name: "卸载进度" })).toBeTruthy();
  });

  // #169: Compose failed partway and the rollback did not finish either.
  it("shows the containers a failed install left as a failure, never as installed", async () => {
    const error =
      "Docker Compose 没有完成启动（compose command failed: exit status 1）; the install could not be rolled back";
    serve(() => [
      app("linkwarden", {
        state: "failed",
        running: 2,
        total: 3,
        webPort: 3428,
        job: job({ appId: "linkwarden", state: "failed", error }),
      }),
    ]);
    const user = userEvent.setup();
    render(<AppCenterPanel />);

    expect(await screen.findByText("上次安装失败")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "打开 Linkwarden" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Linkwarden，安装失败" }));
    const failed = screen.getByRole("region", { name: "安装失败" });
    expect(within(failed).getByText(error)).toBeTruthy();
    expect(within(failed).getByText(/3 个容器留在 Docker 中（2 个运行中）/)).toBeTruthy();
    expect(screen.queryByText(/个容器运行中/)).toBeNull();

    await user.click(screen.getByRole("button", { name: "更多操作" }));
    expect(screen.getByRole("menuitem", { name: "卸载" })).toBeTruthy();
    await user.keyboard("{Escape}");
    await user.click(within(failed).getByRole("button", { name: "重新安装" }));
    expect(await screen.findByRole("dialog", { name: "安装计划" })).toBeTruthy();
  });

  it("does not show an earlier failure as the result of a new install", async () => {
    const earlier = job({
      state: "failed",
      output: ["obsolete output"],
      error: "pull access denied",
      startedAt: "2026-10-12T08:00:00Z",
    });
    const retried = job({ startedAt: "2026-10-12T09:00:00Z" });
    let memos = app("memos", { job: earlier });
    serve(
      () => [memos],
      () => retried,
    );
    const user = userEvent.setup();
    render(<AppCenterPanel />);

    await user.click(await screen.findByRole("button", { name: "安装 Memos" }));
    const plan = await screen.findByRole("dialog", { name: "安装计划" });
    await within(plan).findByText("app-memos");
    await user.click(within(plan).getByRole("button", { name: "确认安装" }));
    // The list still reports the earlier failed job until the agent's next answer.
    const progress = await screen.findByRole("dialog", { name: "安装进度" });
    expect(within(progress).queryAllByText("obsolete output")).toHaveLength(0);

    memos = { ...memos, job: { ...retried, state: "failed", error: "port is already allocated" } };
    await refresh();
    const failed = await screen.findByRole("dialog", { name: "安装失败" });
    expect(within(failed).getByText("port is already allocated")).toBeTruthy();
  });

  it("holds an install while another app's job runs", async () => {
    serve(() => [
      app("memos"),
      app("navidrome", { category: "media", state: "installing", job: job({ appId: "navidrome" }) }),
    ]);
    const user = userEvent.setup();
    render(<AppCenterPanel />);

    await user.click(await screen.findByRole("button", { name: "安装 Memos" }));
    const plan = await screen.findByRole("dialog", { name: "安装计划" });
    await within(plan).findByText("app-memos");
    expect(within(plan).getByText("Navidrome 正在安装，完成后才能开始安装。")).toBeTruthy();
    expect((within(plan).getByRole("button", { name: "确认安装" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("lists installed apps and uninstalls one from its menu", async () => {
    let memos = app("memos", { state: "installed", running: 1, total: 1, webPort: 5230 });
    const posts = serve(
      () => [memos, app("navidrome", { category: "media" })],
      () => {
        memos = { ...memos, state: "uninstalling", job: job({ action: "uninstall" }) };
        return job({ action: "uninstall" });
      },
    );
    const openDocker = vi.fn();
    const user = userEvent.setup();
    render(<AppCenterPanel onOpenDocker={openDocker} />);

    const nav = await screen.findByRole("navigation", { name: "应用中心导航" });
    await user.click(within(nav).getByRole("button", { name: /已安装/ }));
    const list = screen.getByRole("list");
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
    expect(within(list).getByText("运行中 · 1 个容器 · 端口 5230")).toBeTruthy();

    await user.click(within(list).getByRole("button", { name: "Memos，已安装" }));
    await user.click(screen.getByRole("button", { name: "更多操作" }));
    await user.click(screen.getByRole("menuitem", { name: "在 Docker 中查看" }));
    expect(openDocker).toHaveBeenCalledExactlyOnceWith("memos");

    const more = screen.getByRole("button", { name: "更多操作" });
    await user.click(more);
    await user.click(screen.getByRole("menuitem", { name: "卸载" }));
    await user.click(
      within(screen.getByRole("dialog", { name: "确认卸载Memos" })).getByRole("button", { name: "取消" }),
    );
    expect(document.activeElement).toBe(more);
    expect(posts).toEqual([]);

    await user.click(more);
    await user.click(screen.getByRole("menuitem", { name: "卸载" }));
    const confirm = screen.getByRole("dialog", { name: "确认卸载Memos" });
    expect(within(confirm).getByText("保留应用数据与命名卷，重新安装后可继续使用")).toBeTruthy();
    await user.click(within(confirm).getByRole("button", { name: "确认卸载" }));
    expect(posts).toEqual(["/api/v1/apps/memos/uninstall"]);
    expect(await screen.findByRole("region", { name: "卸载进度" })).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "确认卸载Memos" })).toBeNull();
  });

  it("shows how each service runs and that Shared is only read", async () => {
    serve(() => [app("navidrome", { category: "media" })], undefined, navidromePlan);
    const user = userEvent.setup();
    render(<AppCenterPanel />);

    await user.click(await screen.findByRole("button", { name: "安装 Navidrome" }));
    const plan = await screen.findByRole("dialog", { name: "安装计划" });
    expect(await within(plan).findByText("将能读取共享空间中的 1 个文件夹", { exact: false })).toBeTruthy();
    expect(within(plan).queryByText("读写", { exact: false })).toBeNull();
    expect(within(plan).getByText("部分服务以镜像自带的身份运行，其余以 app-navidrome 运行")).toBeTruthy();
    expect(within(plan).getByText("UID 30004，没有特权能力，经 a-nas-users 只读访问共享空间")).toBeTruthy();
    expect(within(plan).getByText("可能是 root，只能访问自己的应用数据")).toBeTruthy();
    expect(within(plan).getByText("共享空间 · 只读")).toBeTruthy();
  });

  it("tells the owner an app runs under older runtime rules", async () => {
    serve(() => [app("memos", { state: "installed", running: 1, total: 1, runtimeOutdated: true })]);
    const user = userEvent.setup();
    render(<AppCenterPanel />);

    await user.click(await screen.findByRole("button", { name: "Memos，已安装" }));
    const status = screen.getByRole("region", { name: "运行状态" });
    expect(within(status).getByRole("note").textContent).toContain("卸载（应用数据会保留）后重新安装");
  });

  it("lists an app from an older agent without an A-NAS category under 其他", async () => {
    serve(() => [app("memos", { category: "" })]);
    render(<AppCenterPanel />);
    expect(
      within(await screen.findByRole("region", { name: "其他" })).getByRole("button", { name: "Memos，可安装" }),
    ).toBeTruthy();
  });

  it("opens all uncategorized applications from the discover shelf and navigation", async () => {
    const uncategorized = Array.from({ length: 6 }, (_, index) =>
      app(`tool-${index}`, { title: `Utility ${index}`, category: "" }),
    );
    const posts = serve(() => [...uncategorized, app("memos", { title: "Notes", category: "notes" })]);
    const user = userEvent.setup();
    render(<AppCenterPanel />);

    const shelf = await screen.findByRole("region", { name: "其他" });
    const names = (container: HTMLElement) =>
      within(container)
        .getAllByRole("button", { name: /，可安装$/ })
        .map((button) => button.textContent);
    expect(names(shelf)).toEqual(["Utility 0", "Utility 1", "Utility 2", "Utility 3"]);
    await user.click(within(shelf).getByRole("button", { name: "全部 6 个" }));
    const main = screen.getByRole("main");
    const nav = screen.getByRole("navigation", { name: "应用中心导航" });
    expect(within(main).getByRole("heading", { name: "其他" })).toBeTruthy();
    expect(names(main)).toEqual(uncategorized.map((item) => item.title));

    await user.type(within(nav).getByRole("textbox", { name: "搜索应用" }), "Utility 5");
    expect(names(main)).toEqual(["Utility 5"]);
    await user.keyboard("{Escape}");
    expect(names(main)).toEqual(uncategorized.map((item) => item.title));
    await user.click(within(nav).getByRole("button", { name: /笔记与知识/ }));
    expect(names(main)).toEqual(["Notes"]);
    await user.click(within(nav).getByRole("button", { name: /其他/ }));
    expect(names(main)).toEqual(uncategorized.map((item) => item.title));
    await user.click(within(nav).getByRole("button", { name: "发现" }));
    expect(names(await screen.findByRole("region", { name: "其他" }))).toEqual(
      uncategorized.slice(0, 4).map((item) => item.title),
    );
    expect(posts).toEqual([]);
  });

  // Moved from the desktop's tests.
  it("explains install conflicts and a disabled App Center", async () => {
    server.use(
      ...appsHandlers(() => catalog()),
      http.post("/api/v1/apps/{appId}/install", ({ response }) =>
        response(409).json(apiError("port_in_use", "a published port is already in use: 5230 is used by other")),
      ),
    );
    const user = userEvent.setup();
    const { unmount } = render(<AppCenterPanel />);
    await user.click(await screen.findByRole("button", { name: "安装 Memos" }));
    await user.click(await screen.findByRole("button", { name: "确认安装" }));
    const conflict = (await screen.findByRole("alert")).textContent;
    expect(conflict).toContain("端口已被占用（5230）");
    expect(conflict).not.toContain("is used by");
    unmount();

    server.use(http.get("/api/v1/apps", ({ response }) => response(503).json(apiError("apps_disabled", "disabled"))));
    render(<AppCenterPanel />);
    expect(await screen.findByText("应用中心未启用")).toBeTruthy();
  });

  it("shows the Docker networks an app creates and refuses them without an address pool", async () => {
    let poolConfigured = true;
    server.use(...appsHandlers(() => catalog()));
    server.use(
      http.get("/api/v1/apps/{appId}/plan", ({ response }) =>
        poolConfigured
          ? response(200).json({ ...memosPlan, networks: ["default"], addressPools: ["10.96.64.0/19"] })
          : response(409).json(apiError("address_pool_missing", "Docker has no address pool for app networks")),
      ),
    );
    const user = userEvent.setup();
    render(<AppCenterPanel />);
    await user.click(await screen.findByRole("button", { name: "Memos，可安装" }));
    await user.click(screen.getByRole("button", { name: "安装" }));
    const plan = await screen.findByRole("dialog", { name: "安装计划" });
    expect(await within(plan).findByText("default")).toBeTruthy();
    expect(within(plan).getByText(/地址只从 10\.96\.64\.0\/19 分配/)).toBeTruthy();

    await user.click(within(plan).getByRole("button", { name: "取消" }));
    poolConfigured = false;
    await user.click(screen.getByRole("button", { name: "安装" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Docker 尚未配置 A-NAS 网络地址池");
  });

  it("explains when app installation is blocked by an unavailable data volume", async () => {
    server.use(
      ...appsHandlers(() => catalog()),
      http.post("/api/v1/apps/{appId}/install", ({ response }) =>
        response(423).json(apiError("volume_unavailable", "the data volume is not available")),
      ),
    );
    const user = userEvent.setup();
    render(<AppCenterPanel />);
    await user.click(await screen.findByRole("button", { name: "Memos，可安装" }));
    await user.click(screen.getByRole("button", { name: "安装" }));
    await user.click(await screen.findByRole("button", { name: "确认安装" }));
    expect((await screen.findByRole("alert")).textContent).toContain("数据卷当前不可用");
  });
});
