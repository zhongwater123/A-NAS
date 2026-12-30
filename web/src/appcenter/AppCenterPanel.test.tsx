import { onlineManager } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { setSession } from "../api/client";
import type { AppJob } from "../api.generated";
import { session } from "../test/fixtures";
import { app, appsHandlers, job, memosPlan } from "../test/handlers/apps";
import { apiError, http, pathOf, server } from "../test/server";
import { fixToday, TODAY } from "../test/today";
import { AppCenterPanel } from "./AppCenterPanel";
import type { CatalogApp, InstallPlan } from "./api";

fixToday();
beforeEach(() => setSession(session()));
afterEach(() => {
  setSession();
  vi.restoreAllMocks();
});

type Answer<T> = T | Response | Promise<T | Response>;
interface Writes {
  plan?: () => Answer<InstallPlan>;
  onWrite?: () => Answer<AppJob>;
}

// serve answers the App Center's reads from apps and plan, asked at every
// request, and each write with the job onWrite starts. The last two may answer
// with an error instead. It returns the writes.
function serve(apps: () => CatalogApp[], { plan = () => memosPlan, onWrite = () => job() }: Writes = {}) {
  const writes: Array<{ path: string; body: unknown; token: string | null }> = [];
  const reply = (answer: object, status: number) =>
    answer instanceof Response ? answer : HttpResponse.json(answer, { status });
  server.use(
    http.untyped.get("/api/v1/apps/:appId/plan", async () => reply(await plan(), 200)),
    http.untyped.post("/api/v1/apps/:appId/:action", async ({ request }) => {
      writes.push({ path: pathOf(request), body: await request.json(), token: request.headers.get("X-CSRF-Token") });
      return reply(await onWrite(), 202);
    }),
    ...appsHandlers(apps),
  );
  return writes;
}

const write = (action: string, body = {}) => ({ path: `/api/v1/apps/memos/${action}`, body, token: "csrf-test" });
const install = (digest = memosPlan.digest) => write("install", { digest });
const failing = (status: number, code: string, message?: string) => () =>
  HttpResponse.json(apiError(code, message), { status });

// press clicks the button of that name as soon as it can be used.
async function press(name: string | RegExp, inside = document.body) {
  const button = await within(inside).findByRole("button", { name });
  await waitFor(() => expect(button).toBeEnabled());
  await userEvent.click(button);
}

// look returns to the page, which reads the list at once instead of at the next poll.
const look = () => act(async () => void document.dispatchEvent(new Event("visibilitychange", { bubbles: true })));
const later = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));

const nav = () => screen.getByRole("navigation", { name: "应用中心导航" });
const sheet = (name: string) => screen.findByRole("dialog", { name });
const texts = (elements: HTMLElement[]) => elements.map((element) => element.textContent);
// Each app of a page's list, as its card or row reads.
const listed = () => texts(within(screen.getByRole("main")).queryAllByRole("listitem"));
const interrupted = "连接中断，正在显示上次读取的应用状态";

describe("browsing", () => {
  it("groups the apps by purpose and finds them by name, category, tagline and description", async () => {
    // Each of the first four has 同步 in another place.
    serve(() => [
      app("memos", { description: "也能同步到手机" }),
      app("immich", { category: "photos", tagline: "相册同步" }),
      app("filebrowser", { category: "files", tagline: "网页文件管理" }),
      app("drive", { category: "tools", title: "同步盘" }),
      app("legacy", { category: "" }), // An older container agent sends no category.
    ]);
    render(<AppCenterPanel />);
    await screen.findByRole("button", { name: "Memos，可安装" });
    expect(screen.getAllByRole("region").map((shelf) => shelf.getAttribute("aria-label"))).toEqual([
      "应用中心简介",
      "照片",
      "文件与同步",
      "笔记与知识",
      "实用工具",
      "其他",
    ]);
    expect(texts(within(nav()).getAllByRole("button"))).toEqual([
      "发现",
      "已安装",
      "照片1",
      "文件与同步1",
      "笔记与知识1",
      "实用工具1",
    ]);
    expect(nav()).toHaveTextContent("5 个应用均经过安全审查清单来自 CasaOS AppStore · 模拟数据");
    await press(/^照片/, nav());
    expect(listed()).toEqual(["Immich相册同步安装"]);

    const search = screen.getByRole("textbox", { name: "搜索应用" });
    await userEvent.type(search, "同步");
    expect(screen.getByText("找到 4 个应用")).toBeVisible();
    expect(listed()).toEqual([
      "同步盘实用工具安装",
      "Filebrowser网页文件管理文件与同步安装",
      "Immich相册同步照片安装",
      "Memos也能同步到手机笔记与知识安装",
    ]);
    // Every word has to match.
    await userEvent.type(search, " 手机");
    expect(listed()).toEqual(["Memos也能同步到手机笔记与知识安装"]);
    await userEvent.type(search, "{Escape}");
    expect(search).toHaveValue("");
    await userEvent.type(search, "不存在");
    expect(screen.getByText("没有匹配的应用")).toBeVisible();
    await press("浏览全部应用");
    expect(screen.getByRole("region", { name: "应用中心简介" })).toBeVisible();
    expect(search).toHaveValue("");
  });

  it("shows an app's details and returns to where the list was left", async () => {
    serve(() => [
      app("memos", {
        version: "0.28.0",
        developer: "usememos",
        updated: "2026-09-30",
        website: "https://usememos.com",
        repo: "https://github.com/usememos/memos",
        docs: "https://usememos.com/docs",
        description:
          "## 特点\n**轻量**笔记，见[介绍](https://usememos.com/about)。\n![截图](https://example.com/shot.png)<button>删除</button>",
        notes: "| 用户名 | 密码 |\n| --- | --- |\n| `admin` | `admin123` |",
      }),
    ]);
    // jsdom has no layout: every text is taller than its fold.
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(400);
    render(<AppCenterPanel />);
    await userEvent.type(await screen.findByRole("textbox", { name: "搜索应用" }), "memos");
    await screen.findByText("找到 1 个应用");
    const main = screen.getByRole("main");
    main.scrollTop = 120;
    await press("Memos，可安装");
    expect(main.scrollTop).toBe(0);
    expect(texts(screen.getAllByRole("definition"))).toEqual([
      "0.28.0",
      "笔记与知识",
      "usememos",
      "无网页界面",
      "2026-09-30",
    ]);

    const notes = screen.getByRole("region", { name: "使用须知" });
    expect(texts(await within(notes).findAllByRole("cell"))).toEqual(["admin", "admin123"]);
    expect(notes).toHaveTextContent("来自应用的上游清单；文件夹与端口以安装计划为准。");
    // The manifest's Markdown loads and runs nothing, and sits below the page's own headings.
    expect(screen.getByRole("heading", { name: "特点", level: 4 })).toBeVisible();
    expect(document.querySelector('img[src="https://example.com/shot.png"]')).toBeNull();
    expect(screen.queryByRole("button", { name: "删除" })).toBeNull();
    const links = screen.getAllByRole("link");
    expect(links.map((link) => [link.textContent, link.getAttribute("href"), link.getAttribute("target")])).toEqual([
      ["介绍", "https://usememos.com/about", "_blank"],
      ["官网", "https://usememos.com", "_blank"],
      ["源码", "https://github.com/usememos/memos", "_blank"],
      ["文档", "https://usememos.com/docs", "_blank"],
    ]);
    await press("展开全部", notes);
    expect(within(notes).getByRole("button", { name: "收起" })).toBeVisible();

    await press("搜索结果");
    expect(listed()).toHaveLength(1);
    expect(main.scrollTop).toBe(120);
    // Another search leaves the app's page.
    await press("Memos，可安装");
    await userEvent.type(screen.getByRole("textbox", { name: "搜索应用" }), "{Backspace}");
    expect(listed()).toHaveLength(1);
  });

  it("puts the notes written for A-NAS first and folds the manifest's own away", async () => {
    serve(() => [app("immich", { notes: "照片保存在共享空间。", upstreamNotes: "点击右上角的设置图标。" })]);
    render(<AppCenterPanel />);
    await press("Immich，可安装");
    const notes = screen.getByRole("region", { name: "使用须知" });
    expect(await within(notes).findByText("照片保存在共享空间。")).toBeVisible();
    const upstream = within(notes).getByRole("group");
    expect(upstream).not.toHaveAttribute("open");
    expect(upstream).toHaveTextContent(/^上游原始说明来自 CasaOS 应用商店.*在 A-NAS 中不适用点击右上角的设置图标。$/);
    expect(notes).not.toHaveTextContent("来自应用的上游清单");
    // The way back is named after the page the app was opened from.
    await press("发现", screen.getByRole("main"));
    expect(screen.queryByRole("region", { name: "使用须知" })).toBeNull();
  });
});

describe("apps and their state", () => {
  it("lists what is installed, being installed or removed, and what failed", async () => {
    const failed = job({ state: "failed" });
    const started = new Date(TODAY.getTime() - 65_000).toISOString();
    serve(() => [
      app("memos", { state: "installed", running: 1, total: 1, webPort: 5230 }),
      app("duplicati", { state: "installed", running: 1, total: 1 }),
      app("immich", { state: "installed", running: 2, total: 4, webPort: 2283 }),
      app("navidrome", { state: "installing", job: job({ startedAt: started }) }),
      app("deluge", { state: "uninstalling", job: job({ action: "uninstall" }) }),
      app("linkwarden", { state: "failed", running: 2, total: 3, webPort: 3428, job: failed }),
      app("n8n", { job: failed }),
      app("openlist", { state: "failed", job: job({ action: "uninstall", state: "failed" }) }),
      app("syncthing"),
    ]);
    render(<AppCenterPanel />);
    await press("全部 9 个");
    expect(listed()).toEqual([
      "Memos打开",
      "Duplicati已安装",
      "Immich2/4 个容器运行中打开",
      "Navidrome安装中",
      "Deluge卸载中",
      "Linkwarden上次安装失败安装",
      "N8n上次安装失败安装",
      "Openlist卸载未完成安装",
      "Syncthing安装",
    ]);
    expect(within(nav()).getByLabelText("有任务进行中")).toBeVisible();
    await press(/^已安装/, nav());
    expect(listed()).toEqual([
      "Memos运行中 · 1 个容器 · 端口 5230打开",
      "Duplicati运行中 · 1 个容器已安装",
      "Immich2/4 个容器运行中打开",
      "Navidrome正在安装 · 已用时 1:05安装中",
      "Deluge正在卸载…卸载中",
      "Linkwarden安装失败，打开查看原因安装",
      "N8n安装失败，打开查看原因安装",
      "Openlist卸载未完成，打开重试安装",
    ]);
    await press("Deluge，卸载中");
    expect(screen.getByRole("region", { name: "卸载进度" })).toBeVisible();
  });

  it("says where an installed app is reached, which containers stopped and that its rules are outdated", async () => {
    serve(() => [
      app("immich", {
        state: "installed",
        running: 1,
        total: 6,
        webPort: 2283,
        runtimeOutdated: true,
        problems: [
          { service: "server", state: "restarting", exitCode: 1 },
          { service: "db", state: "exited", exitCode: 137 },
          { service: "cache", state: "created", exitCode: 0 },
          { service: "ml", state: "paused", exitCode: 0 },
          { service: "proxy", state: "removing", exitCode: 0 },
        ],
        job: job({ state: "succeeded", output: ["Container immich  Started"] }),
      }),
    ]);
    const openDocker = vi.fn();
    render(<AppCenterPanel onOpenDocker={openDocker} />);
    await press("Immich，已安装 · 1/6 运行");
    const status = screen.getByRole("region", { name: "运行状态" });
    expect(status).toHaveTextContent("已安装 · 1/6 个容器运行中在局域网中访问 http://localhost:2283/");
    expect(within(status).getByRole("link")).toHaveAttribute("href", "http://localhost:2283/");
    expect(texts(within(status).getAllByRole("listitem"))).toEqual([
      "容器 server 不断重启（退出码 1）",
      "容器 db 已退出（退出码 137）",
      "容器 cache 没有启动",
      "容器 ml 已暂停",
      "容器 proxy 没有运行",
      "原因通常在容器日志里，可在 Docker 中查看。",
    ]);
    expect(within(status).getByRole("note")).toHaveTextContent("卸载（应用数据会保留）后重新安装");
    expect(within(status).getByRole("group")).toHaveTextContent("上次安装的输出Container immich Started");
    await press("在 Docker 中查看", status);
    expect(openDocker).toHaveBeenCalledExactlyOnceWith("immich");
  });

  it("keeps a generated login hidden until asked, and copies it", async () => {
    const secret = "generated-for-this-nas";
    const credentials = [{ label: "管理员密码", username: "admin", secret }];
    serve(() => [app("openlist", { state: "installed", running: 1, total: 1, credentials })]);
    const copied: Array<string | undefined> = [];
    const copy = () => Boolean(copied.push(document.querySelector("textarea")?.value));
    Object.defineProperty(document, "execCommand", { value: copy, configurable: true });
    onTestFinished(() => void Reflect.deleteProperty(document, "execCommand"));
    render(<AppCenterPanel />);
    await press("Openlist，已安装");
    const logins = screen.getByLabelText("登录信息");
    expect(logins).toHaveTextContent(/^登录信息账号admin管理员密码•{14}由 A-NAS 为本机随机生成/);
    await press("复制管理员密码", logins);
    expect(copied).toEqual([secret]);
    expect(within(logins).getByRole("button", { name: "已复制" })).toHaveFocus();
    expect(logins).not.toHaveTextContent(secret);
    await press("显示管理员密码", logins);
    expect(within(logins).getByText(secret)).toBeVisible();
  });

  it("warns of a password the manifest publishes", async () => {
    const credentials = [{ label: "管理员密码", username: "admin", secret: "published", upstream: true }];
    serve(() => [app("photoprism", { state: "installed", running: 1, total: 1, credentials })]);
    render(<AppCenterPanel />);
    await press("Photoprism，已安装");
    const logins = screen.getByLabelText("登录信息");
    expect(logins).toHaveTextContent("这是安装清单公开的默认密码，任何人都查得到。");
    expect(logins).not.toHaveTextContent("随机生成");
  });

  // #169: Compose failed partway and the rollback did not finish either.
  it("shows the containers a failed install left as a failure, never as installed", async () => {
    const error = "Docker Compose 没有完成启动; the install could not be rolled back";
    const failure = job({ state: "failed", error });
    serve(() => [app("memos", { state: "failed", running: 2, total: 3, webPort: 5230, job: failure })]);
    render(<AppCenterPanel />);
    await press("Memos，安装失败");
    const failed = screen.getByRole("region", { name: "安装失败" });
    expect(failed).toHaveTextContent(error);
    expect(failed).toHaveTextContent("回滚没有完成：3 个容器留在 Docker 中（2 个运行中）");
    expect(screen.queryByRole("button", { name: "打开" })).toBeNull();
    expect(screen.queryByText(/个容器运行中/)).toBeNull();
    await press("更多操作");
    await userEvent.click(screen.getByRole("menuitem", { name: "卸载" }));
    expect(await sheet("确认卸载Memos")).toBeVisible();
  });
});

describe("the install plan", () => {
  const shared = { hostPath: "/srv/a-nas/data/spaces/shared/Media", containerPath: "/media", kind: "shared" } as const;
  it.each<{ what: string; plan: Partial<InstallPlan>; says: string[] }>([
    {
      what: "an app with its own data only",
      plan: {},
      says: [
        "账号 app-memos",
        "只访问自己的应用数据，不能访问共享空间或个人空间。",
        "应用数据 1 个",
        "/srv/a-nas/data/apps/memos/memos",
        "5230/tcp",
        "WebUI 端口",
        "使用 Docker 默认网桥，不新建网络",
        "1 个镜像",
        "neosmemo/memos:0.28.0",
        "name: a-nas-memos",
      ],
    },
    {
      what: "an app that reads Shared, beside a service of its image's user",
      plan: {
        services: [
          { service: "memos", runAs: "app", shared: "read" },
          { service: "cache", runAs: "image" },
        ],
        mounts: [...memosPlan.mounts, { ...shared, readOnly: true }],
      },
      says: [
        "Memos 将能读取共享空间中的 1 个文件夹，不能修改或删除其中的文件；卸载时撤销，不能访问任何人的个人空间。",
        "部分服务以镜像自带的身份运行，其余以 app-memos 运行",
        "应用账号",
        "UID 30000，没有特权能力，经 a-nas-users 只读访问共享空间",
        "镜像自带身份",
        "可能是 root，只能访问自己的应用数据",
        "应用数据 1 个 · 共享空间 1 个",
        "共享空间 · 只读",
        shared.hostPath,
      ],
    },
    {
      what: "an app that writes to Shared, with a network and a login of its own",
      plan: {
        services: [{ service: "memos", runAs: "app-after-init", shared: "write" }],
        mounts: [{ ...shared, readOnly: false }],
        networks: ["default"],
        addressPools: ["10.96.64.0/19"],
        credentials: [{ label: "管理员密码", secret: "generated" }],
      },
      says: [
        "Memos 将能读写共享空间中的 1 个文件夹，与成员的权限相同；卸载时撤销，不能访问任何人的个人空间。",
        "以 root 初始化后，以独立账号 app-memos 运行",
        "初始化后降权",
        "入口程序以 root 准备后，以 UID 30000 运行，经 a-nas-users 读写共享空间",
        "共享空间",
        "新建 1 个网络",
        "default",
        "地址只从 10.96.64.0/19 分配，不占用局域网网段",
        "管理员密码",
      ],
    },
    {
      what: "services that all run as their image's user",
      plan: { services: [{ service: "memos", runAs: "image" }] },
      says: ["以镜像自带的身份运行，可能是 root"],
    },
    {
      what: "services that all run as the app",
      plan: { services: [{ service: "memos", runAs: "app" }] },
      says: ["以独立账号 app-memos 运行", "UID 30000，没有特权能力"],
    },
  ])("lists what $what may use", async ({ plan, says }) => {
    serve(() => [app("memos")], { plan: () => ({ ...memosPlan, ...plan }) });
    render(<AppCenterPanel />);
    await press("安装 Memos");
    const content = within(await screen.findByRole("region", { name: "安装内容" }));
    for (const text of says) expect(content.getByText(text)).toBeInTheDocument();
  });

  it("says why there is no plan, and makes one on request", async () => {
    let plan = failing(409, "address_pool_missing");
    serve(() => [app("memos")], { plan: () => plan() });
    render(<AppCenterPanel />);
    await press("安装 Memos");
    expect(await screen.findByRole("alert")).toHaveTextContent("Docker 尚未配置 A-NAS 网络地址池");
    expect(screen.queryByRole("button", { name: "确认安装" })).toBeNull();
    plan = () => HttpResponse.json(memosPlan);
    await press("重新生成计划");
    expect(await screen.findByText("计划摘要 dddddddddddd")).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("gives a plan a minute, then says that nothing was installed", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const plan = vi.fn(() => new Promise<never>(() => {}));
    serve(() => [app("memos")], { plan });
    render(<AppCenterPanel />);
    await press("安装 Memos");
    await waitFor(() => expect(plan).toHaveBeenCalled());
    await later(55_000);
    expect(screen.getByText("正在生成安装计划…")).toBeVisible();
    await later(5_000);
    expect(await screen.findByRole("alert")).toHaveTextContent("读取安装计划超时，未提交安装");
  });

  it.each([
    ["Escape", () => userEvent.keyboard("{Escape}")],
    ["取消", () => press("取消")],
  ])("closes on %s, back at the install button", async (_, dismiss) => {
    const writes = serve(() => [app("memos")]);
    render(<AppCenterPanel />);
    await press("Memos，可安装");
    await press("安装");
    await sheet("安装计划");
    await dismiss();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("button", { name: "安装" })).toHaveFocus();
    expect(writes).toEqual([]);
  });

  it("cannot be confirmed while another app's job runs", async () => {
    serve(() => [app("memos"), app("navidrome", { state: "installing", job: job({ appId: "navidrome" }) })]);
    render(<AppCenterPanel />);
    await press("安装 Memos");
    const plan = await sheet("安装计划");
    await within(plan).findByText("版本 0.28.0 · 确认后 A-NAS 将执行下列操作");
    expect(within(plan).getByText("Navidrome 正在安装，完成后才能开始安装。")).toBeVisible();
    expect(within(plan).getByRole("button", { name: "确认安装" })).toBeDisabled();
    await userEvent.click(plan.parentElement!); // Beside the sheet.
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("closes when its app has left the catalog, not when that cannot be read", async () => {
    let apps = [app("memos")];
    serve(() => apps);
    render(<AppCenterPanel />);
    await press("安装 Memos");
    const plan = await sheet("安装计划");
    server.use(http.untyped.get("/api/v1/apps", failing(503, "apps_unavailable"), { once: true }));
    await look();
    expect(await within(plan).findByText(interrupted)).toBeVisible();
    apps = [];
    await look();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByRole("textbox", { name: "搜索应用" })).toHaveFocus();
  });
});

describe("installing", () => {
  it("sends the confirmed plan, follows the job and opens the app", async () => {
    // The server writes its times like this.
    const started = job({ startedAt: "2026-10-12T17:00:00.123456789+08:00" });
    const credentials = [{ label: "管理员密码", secret: "generated" }];
    let memos = app("memos", { webPort: 5230, notes: "默认账号 `admin`", credentials });
    const writes = serve(() => [memos], {
      onWrite: () => {
        memos = { ...memos, state: "installing", job: { ...started, output: ["Pulling images"] } };
        return started;
      },
    });
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    render(<AppCenterPanel />);
    await press("安装 Memos");
    await screen.findByText("计划摘要 dddddddddddd");
    expect(writes).toEqual([]);
    await press("确认安装");
    const progress = await sheet("安装进度");
    await waitFor(() => expect(progress).toHaveTextContent("Pulling images"));
    expect(progress).toHaveTextContent("正在安装 Memos");
    expect(within(progress).queryByRole("note")).toBeNull();

    memos = { ...memos, state: "installed", running: 1, total: 1, job: { ...started, state: "succeeded" } };
    await look();
    const done = await sheet("安装完成");
    expect(done).toHaveTextContent("Memos 已安装1/1 个容器运行中 · 端口 5230登录信息管理员密码");
    expect(await within(done).findByText("admin")).toBeVisible();
    await press("打开 Memos");
    expect(open).toHaveBeenCalledExactlyOnceWith("http://localhost:5230/", "_blank", "noopener,noreferrer");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByText("已安装 · 1/1 个容器运行中")).toBeVisible();
    expect(writes).toEqual([install()]);
  });

  it("installs again after a failure, in the background, without showing the old one as the result", async () => {
    const earlier = job({
      state: "failed",
      startedAt: "2026-10-12T08:00:00Z",
      error: "拉取失败",
      output: ["旧的输出"],
    });
    const retried = job({ startedAt: "2026-10-12T09:00:00Z", output: ["新的输出"] });
    let memos = app("memos", { job: earlier });
    serve(() => [memos], { onWrite: () => retried });
    render(<AppCenterPanel />);
    await press("Memos，安装失败");
    const failed = screen.getByRole("region", { name: "安装失败" });
    expect(failed).toHaveTextContent("拉取失败");
    expect(failed).toHaveTextContent("旧的输出");
    await press("重新安装", failed);
    await press("确认安装");
    // The list still has the earlier job until the agent's next answer.
    const progress = await sheet("安装进度");
    expect(progress).toHaveTextContent("新的输出");
    expect(progress).not.toHaveTextContent("旧的输出");

    memos = { ...memos, state: "installing", job: retried };
    await press("在后台继续");
    expect(screen.queryByRole("dialog")).toBeNull();
    await look();
    expect(await screen.findByRole("region", { name: "安装进度" })).toHaveTextContent("新的输出");
    memos = { ...memos, state: "available", job: { ...retried, state: "failed", error: "端口被占用" } };
    await look();
    expect(await screen.findByRole("region", { name: "安装失败" })).toHaveTextContent("端口被占用");
  });

  it.each([
    [409, "port_in_use", "a published port is already in use: 5230 is used by other", "端口已被占用（5230）"],
    [409, "name_in_use", "a container name is already in use: memos", "容器名已被占用（memos）"],
    [423, "volume_unavailable", "offline", "数据卷当前不可用，请检查存储状态后重试"],
  ])("says why the NAS refused (%s %s), and can be confirmed again", async (status, code, message, said) => {
    let answer: () => Answer<AppJob> = failing(status, code, message);
    const writes = serve(() => [app("memos")], { onWrite: () => answer() });
    render(<AppCenterPanel />);
    await press("安装 Memos");
    await press("确认安装");
    expect((await screen.findByRole("alert")).textContent).toBe(said);
    answer = () => job();
    await press("确认安装");
    expect(await sheet("安装进度")).toBeVisible();
    expect(writes).toEqual([install(), install()]);
  });

  it("asks to confirm the new plan when the catalog has changed", async () => {
    const [first, next] = ["d", "e"].map((letter) => letter.repeat(64));
    let digest = first;
    const writes = serve(() => [app("memos")], {
      plan: () => ({ ...memosPlan, digest }),
      onWrite: () => {
        digest = next;
        return writes.length === 1 ? failing(409, "plan_changed")() : job();
      },
    });
    render(<AppCenterPanel />);
    await press("安装 Memos");
    await press("确认安装");
    expect(await screen.findByRole("alert")).toHaveTextContent("应用清单已变化，请重新确认安装计划");
    await screen.findByText("计划摘要 eeeeeeeeeeee");
    await press("确认安装");
    await sheet("安装进度");
    expect(writes).toEqual([install(first), install(next)]);
  });
});

describe("an install without a usable receipt", () => {
  const previous = job({ state: "failed", startedAt: "2026-10-12T09:00:00Z", error: "上次的失败" });
  const newer = job({ state: "succeeded", startedAt: "2026-10-12T10:00:00Z" });
  const json = { headers: { "Content-Type": "application/json" } };

  it.each<[string, () => Response]>([
    ["no answer", () => HttpResponse.error()],
    ["503", failing(503, "apps_unavailable")],
    ["502", failing(502, "app_engine_error")],
    ["408", failing(408, "request_timeout")],
    ["half a job", () => new HttpResponse('{"appId":', { status: 202, ...json })],
    ["another app's job", () => HttpResponse.json({ ...newer, appId: "navidrome" }, { status: 202 })],
    ["the job with another status", () => HttpResponse.json(newer)],
  ])("is not sent again after %s, but looked up in the list", async (_, onWrite) => {
    let memos = app("memos", { job: previous });
    const writes = serve(() => [memos], { onWrite });
    render(<AppCenterPanel />);
    await press("安装 Memos");
    await press("确认安装");
    const unknown = await sheet("安装状态未确认");
    expect(within(unknown).getByRole("alert")).toHaveTextContent("未收到安装回执。");
    expect(texts(within(unknown).getAllByRole("button"))).toEqual(["关闭", "刷新安装状态"]);
    memos = { ...memos, state: "installed", running: 1, total: 1, job: newer };
    await press("刷新安装状态");
    const done = await sheet("安装完成");
    expect(within(done).getByRole("note")).toHaveTextContent("未收到安装回执，以下是应用的当前状态。");
    expect(writes).toEqual([install()]);
  });

  it("is given up after two minutes", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const writes = serve(() => [app("memos")], { onWrite: () => new Promise<never>(() => {}) });
    render(<AppCenterPanel />);
    await press("安装 Memos");
    await press("确认安装");
    await waitFor(() => expect(writes).toHaveLength(1));
    await later(115_000);
    expect(screen.getByRole("button", { name: "正在提交…" })).toBeDisabled();
    await later(5_000);
    expect(await sheet("安装状态未确认")).toBeVisible();
    expect(writes).toHaveLength(1);
  });

  it("goes only by a newer install job of the same app", async () => {
    let memos = app("memos", { job: previous });
    const writes = serve(() => [memos], { onWrite: () => HttpResponse.error() });
    render(<AppCenterPanel />);
    await press("安装 Memos");
    await press("确认安装");
    await sheet("安装状态未确认");
    const sameSecond = { ...newer, startedAt: "2026-10-12T09:00:00.9Z" };
    for (const [title, unproven] of Object.entries<Partial<CatalogApp>>({
      "the earlier job": { job: previous },
      "a job of the same second": { state: "installed", job: sameSecond },
      "an uninstall": { job: { ...newer, action: "uninstall", state: "failed" } },
      "another app's job": { state: "installed", job: { ...newer, appId: "navidrome" } },
      "no job": { state: "installed" },
      "a job that does not fit the state": { job: newer },
    })) {
      memos = app("memos", { ...unproven, tagline: title });
      await press("刷新安装状态");
      // This list is on the page behind the sheet.
      expect(await within(screen.getByRole("main")).findAllByText(title)).not.toHaveLength(0);
      expect(screen.getByRole("dialog", { name: "安装状态未确认" })).toBeVisible();
    }
    memos = app("memos", { state: "installing", job: { ...newer, state: "running", output: ["Pulling images"] } });
    await press("刷新安装状态");
    expect(await sheet("安装进度")).toHaveTextContent("Pulling images");
    memos = app("memos", { job: { ...newer, state: "failed", error: "这次的失败" } });
    await look();
    const failed = await sheet("安装失败");
    expect(failed).toHaveTextContent("这次的失败");
    await press("重新查看安装计划", failed);
    expect(await screen.findByText("计划摘要 dddddddddddd")).toBeVisible();
    expect(writes).toHaveLength(1);
  });

  it("says nothing of the result once the app has left the catalog, nor when it returns with another job", async () => {
    let apps = [app("memos")];
    const writes = serve(() => apps, { onWrite: () => job({ startedAt: previous.startedAt }) });
    render(<AppCenterPanel />);
    await press("安装 Memos");
    await press("确认安装");
    await sheet("安装进度");
    apps = [];
    await look();
    expect(await sheet("安装状态未确认")).toHaveTextContent("当前应用清单没有返回这个应用，不能据此判断安装结果。");
    apps = [app("memos", { state: "installed", job: newer })];
    await press("刷新安装状态");
    await screen.findByText(/当前应用清单没有能与这次安装对应的状态/);
    expect(writes).toHaveLength(1);
  });
});

describe("uninstalling", () => {
  it("asks first, says why the NAS refuses, and shows the progress", async () => {
    let memos = app("memos", { state: "installed", running: 1, total: 1 });
    let answer: () => Answer<AppJob> = failing(409, "app_busy");
    const writes = serve(() => [memos], { onWrite: () => answer() });
    const openDocker = vi.fn();
    render(<AppCenterPanel onOpenDocker={openDocker} />);
    await press("Memos，已安装");
    const choose = async (name: string) => {
      await press("更多操作");
      await userEvent.click(screen.getByRole("menuitem", { name }));
    };
    await choose("在 Docker 中查看");
    expect(openDocker).toHaveBeenCalledExactlyOnceWith("memos");
    await choose("卸载");
    expect(texts(within(await sheet("确认卸载Memos")).getAllByRole("listitem"))).toEqual([
      "停止并删除它的容器、Docker 网络、匿名卷和未被其他容器使用的镜像",
      "保留应用数据与命名卷，重新安装后可继续使用",
      "如果它获得过共享空间的访问，立即撤销",
    ]);
    await press("取消");
    expect(screen.getByRole("button", { name: "更多操作" })).toHaveFocus();
    expect(writes).toEqual([]);

    await choose("卸载");
    await press("确认卸载");
    expect(await screen.findByRole("alert")).toHaveTextContent("另一个应用正在安装或卸载，请稍候");
    answer = () => {
      const pending = job({ action: "uninstall", output: ["Container memos  Stopping"] });
      memos = { ...memos, state: "uninstalling", job: pending };
      return pending;
    };
    await press("确认卸载");
    expect(await screen.findByRole("region", { name: "卸载进度" })).toHaveTextContent("Container memos Stopping");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(writes).toEqual([write("uninstall"), write("uninstall")]);
  });

  it("can be tried again when something was left", async () => {
    const incomplete = job({ action: "uninstall", state: "failed", error: "镜像清理失败" });
    const writes = serve(() => [app("memos", { state: "failed", job: incomplete })]);
    render(<AppCenterPanel />);
    await press("Memos，卸载未完成");
    const failed = screen.getByRole("region", { name: "卸载未完成" });
    expect(failed).toHaveTextContent("镜像清理失败重试卸载应用数据仍保留，重试会继续清理残留资源。");
    await press("重试卸载", failed);
    await press("确认卸载");
    await waitFor(() => expect(writes).toEqual([write("uninstall")]));
  });
});

describe("reading the list", () => {
  const memos = [app("memos", { state: "installed", running: 1, total: 1 })];

  it("offers to connect again when it cannot be read, also when the browser calls itself offline", async () => {
    // The browser may know no internet while the NAS is on the same network.
    onlineManager.setOnline(false);
    onTestFinished(() => onlineManager.setOnline(true));
    serve(() => memos);
    server.use(http.untyped.get("/api/v1/apps", failing(503, "apps_unavailable"), { once: true }));
    render(<AppCenterPanel />);
    expect(await screen.findByText("无法连接应用中心")).toBeVisible();
    await press("重新连接");
    expect(await screen.findByRole("button", { name: "Memos，已安装" })).toBeVisible();
  });

  it("says that the App Center is not enabled", async () => {
    server.use(http.untyped.get("/api/v1/apps", failing(503, "apps_disabled")));
    render(<AppCenterPanel />);
    expect(await screen.findByText("应用中心未启用")).toBeVisible();
  });

  it("follows a job, waits 30 seconds for an answer and keeps the last state meanwhile", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let reads = 0;
    server.use(
      http.get("/api/v1/apps", async ({ response }) => {
        if (++reads === 2) await new Promise(() => {});
        const apps = reads === 1 ? [app("memos", { state: "installing", job: job() })] : memos;
        return response(200).json({ dataSource: "simulated", apps });
      }),
    );
    render(<AppCenterPanel />);
    await screen.findByRole("button", { name: "Memos，安装中" });
    await later(1_500);
    await waitFor(() => expect(reads).toBe(2));
    // The container agent may take 20 s; neither the next poll nor a return to the page ends the read.
    await later(25_000);
    await look();
    expect(reads).toBe(2);
    expect(screen.queryByText(interrupted)).toBeNull();
    await later(5_000);
    expect(await screen.findByText(interrupted)).toBeVisible();
    expect(screen.getByRole("button", { name: "Memos，安装中" })).toBeVisible();
    await later(1_500);
    expect(await screen.findByRole("button", { name: "Memos，已安装" })).toBeVisible();
    expect(screen.queryByText(interrupted)).toBeNull();
  });

  it("reads every 10 seconds, but not while the window is minimized or the page hidden", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const reads = vi.fn(() => memos);
    serve(reads);
    const shown = (minimized: boolean) => (
      <div data-window-id="apps" hidden={minimized}>
        <AppCenterPanel />
      </div>
    );
    const { rerender } = render(shown(false));
    const minimize = (minimized: boolean) => act(async () => rerender(shown(minimized)));
    await screen.findByRole("button", { name: "Memos，已安装" });
    await later(10_000);
    await waitFor(() => expect(reads).toHaveBeenCalledTimes(2));

    await minimize(true);
    await later(30_000);
    expect(reads).toHaveBeenCalledTimes(2);
    await minimize(false);
    await waitFor(() => expect(reads).toHaveBeenCalledTimes(3));

    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    await look();
    await later(30_000);
    expect(reads).toHaveBeenCalledTimes(3);
    visibility.mockReturnValue("visible");
    await look();
    await waitFor(() => expect(reads).toHaveBeenCalledTimes(4));
  });
});
