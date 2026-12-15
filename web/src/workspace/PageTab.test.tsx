import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { localConsoleScreenSaverIdleMs } from "../lib/localConsole";
import { session } from "../test/fixtures";
import {
  addVersion,
  nobody,
  other,
  reader,
  version,
  type WorkspaceStore,
  workspaceHandlers,
  workspacePage,
  workspaceStore,
} from "../test/handlers/workspace";
import { apiError, http, server } from "../test/server";
import type { FromFrame } from "./frame/protocol";
import { PageTab } from "./PageTab";

let store: WorkspaceStore;
beforeEach(() => {
  store = workspaceStore([workspacePage("page_prd", "家庭相册分享 PRD", [version(1), version(2, { note: "" })])]);
  server.use(
    http.get("/api/v1/session", ({ response }) =>
      response(200).json(session({ id: reader.id, username: reader.name, role: "member" }, { csrfToken: "csrf" })),
    ),
    http.get("/api/v1/profiles", ({ response }) => response(200).json({ items: [] })),
    ...workspaceHandlers(store),
  );
});

// The device's own screen loads the screen saver's videos and sleep setting.
const deviceScreen = () => {
  window.history.replaceState(null, "", "/workspace/page_prd?local-console=1");
  server.use(
    http.untyped.get(`${window.location.origin}/local-console/screensavers`, () => HttpResponse.json({ videos: [] })),
    http.get("/api/v1/local-display", ({ response }) => response(200).json({ sleepAfterMinutes: 10 })),
  );
};
afterEach(() => {
  vi.useRealTimers();
  window.history.replaceState(null, "", "/");
});

const frame = async () => (await screen.findByTitle(/^页面：/)) as HTMLIFrameElement;
// fromFrame is a message from the page's frame, whose origin is opaque.
async function fromFrame(message: FromFrame) {
  const source = (await frame()).contentWindow;
  act(() => {
    window.dispatchEvent(new MessageEvent("message", { data: message, origin: "null", source }));
  });
}

describe("共享页面的标签页", () => {
  it("shows the page alone, in a sandbox of its own, named after it", async () => {
    render(<PageTab pageId="page_prd" />);
    const shown = await frame();
    expect(shown.getAttribute("sandbox")).toBe("allow-scripts");
    expect(shown.getAttribute("src")).toBe("/api/v1/workspace/pages/page_prd/versions/2/view");
    expect(screen.getByRole("heading", { level: 1, name: "家庭相册分享 PRD" })).toBeTruthy();
    await waitFor(() => expect(document.title).toBe("家庭相册分享 PRD · 共享工作区"));
    // Managing the page is the window's: the tab picks, switches and exports.
    expect(screen.getByRole("button", { name: "选取" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "导出" }).getAttribute("href")).toBe(
      "/api/v1/workspace/pages/page_prd/versions/2/file",
    );
    expect(screen.queryByRole("button", { name: /更多操作/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "关闭" })).toBeNull();
  });

  it("says the page is open while the tab can be seen, and whether the member is using it", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let focused = false;
    vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
    let hidden = false;
    Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
    const visibility = (value: boolean) => {
      hidden = !value;
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
    };
    try {
      render(<PageTab pageId="page_prd" />);
      const open = {
        pageId: "page_prd",
        version: 2,
        tab: expect.stringMatching(/^[A-Za-z0-9_-]{1,64}$/),
        seq: expect.any(Number),
      };
      await waitFor(() => expect(store.viewing).toEqual({ ...open, focused: false }));
      // Getting the focus makes it the tab the member uses.
      focused = true;
      act(() => {
        window.dispatchEvent(new Event("focus"));
      });
      await waitFor(() => expect(store.viewing).toEqual({ ...open, focused: true }));
      // Said again every minute: the service forgets a tab that goes quiet.
      store.viewing = undefined;
      await act(() => vi.advanceTimersByTimeAsync(60_000));
      await waitFor(() => expect(store.viewing).toEqual({ ...open, focused: true }));
      // A tab in the background takes it back and stays quiet.
      visibility(false);
      await waitFor(() => expect(store.viewing).toBeUndefined());
      const reports = store.reports.length;
      await act(() => vi.advanceTimersByTimeAsync(120_000));
      expect(store.reports.length).toBe(reports);
      visibility(true);
      await waitFor(() => expect(store.viewing).toEqual({ ...open, focused: true }));
      act(() => {
        window.dispatchEvent(new Event("pagehide"));
      });
      await waitFor(() => expect(store.viewing).toBeUndefined());
      // Each report and take-back counts up, so the service can drop one
      // that arrives after a newer one.
      expect(store.seqs.length).toBeGreaterThan(4);
      expect(store.seqs.every((seq, i) => i === 0 || seq > store.seqs[i - 1])).toBe(true);
    } finally {
      delete (document as { hidden?: boolean }).hidden;
    }
  });

  it("shows whose agent is at work on the page and who else has it open", async () => {
    const page = store.pages[0];
    page.presence = {
      viewers: [
        { member: reader, version: 2, since: "2026-11-26T08:00:00Z" },
        { member: other, version: 1, since: "2026-11-26T08:01:00Z" },
      ],
      agents: [
        {
          member: other,
          via: { kind: "codex", name: "笔记本" },
          action: "read",
          version: 2,
          at: new Date().toISOString(),
        },
      ],
    };
    render(<PageTab pageId="page_prd" />);
    // The reader's own face is left out.
    expect(await screen.findByRole("img", { name: "正在看：bob（v1）" })).toBeTruthy();
    expect(screen.getByText("bob 经 笔记本 读了 v2")).toBeTruthy();
    // When the agent saves, the service ends its work there.
    page.presence = nobody();
    await waitFor(() => expect(screen.queryByText("bob 经 笔记本 读了 v2")).toBeNull(), { timeout: 6_000 });
    expect(screen.queryByRole("img", { name: /正在看/ })).toBeNull();
  });

  it.each([1, 2])("reloads an open page when restored history ends at v%i", async (latest) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let key = "before";
    server.use(
      http.get("/api/v1/workspace/pages/{pageId}", ({ response }) =>
        response(200).json({ ...store.pages[0], historyKey: key }),
      ),
    );
    render(<PageTab pageId="page_prd" />);
    const prior = await frame();
    key = "restored";
    store.pages[0] = workspacePage(
      "page_prd",
      "恢复的页面",
      latest === 1 ? [version(1)] : [version(1), version(2, { note: " restored" })],
    );
    await act(() => vi.advanceTimersByTimeAsync(3000));
    await screen.findByRole("heading", { name: "恢复的页面" });
    const restored = await frame();
    expect(restored).not.toBe(prior);
    expect(restored.getAttribute("src")).toContain("/versions/" + latest + "/view");
    expect(screen.getByRole("link", { name: "导出" })).toHaveAttribute(
      "href",
      "/api/v1/workspace/pages/page_prd/versions/" + latest + "/file",
    );
    key = "appended";
    addVersion(store, "page_prd", { note: "恢复后新增" });
    await act(() => vi.advanceTimersByTimeAsync(3000));
    await waitFor(async () =>
      expect((await frame()).getAttribute("src")).toContain("/versions/" + (latest + 1) + "/view"),
    );
  });

  it("keeps the older version the reader chose when the service restarts", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let key = "before";
    server.use(
      http.get("/api/v1/workspace/pages/{pageId}", ({ response }) =>
        response(200).json({ ...store.pages[0], historyKey: key }),
      ),
    );
    render(<PageTab pageId="page_prd" version={1} />);
    const prior = await frame();
    await fromFrame({ type: "anas:scrolled", y: 360 });
    key = "after";
    await act(() => vi.advanceTimersByTimeAsync(3000));
    await waitFor(async () => expect(await frame()).not.toBe(prior));
    expect((await frame()).getAttribute("src")).toBe("/api/v1/workspace/pages/page_prd/versions/1/view?scroll=360");
  });

  it("reuses unchanged history while showing current presence and a newly saved version", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const requests: Array<string | null> = [];
    server.use(
      http.get("/api/v1/workspace/pages/{pageId}", ({ query, response }) => {
        const known = query.get("historyKey");
        requests.push(known);
        const page = store.pages[0];
        const historyKey = `fixture:${page.latest.version}`;
        return response(200).json({
          ...page,
          historyKey,
          versions: known === historyKey ? [] : page.versions,
        });
      }),
    );
    render(<PageTab pageId="page_prd" />);
    await frame();
    expect(requests).toEqual([""]);
    store.pages[0].title = "新标题";
    store.pages[0].presence = {
      viewers: [{ member: other, version: 1, since: "2026-11-26T08:01:00Z" }],
      agents: [],
    };
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    expect(await screen.findByRole("heading", { name: "新标题" })).toBeTruthy();
    expect(screen.getByRole("img", { name: "正在看：bob（v1）" })).toBeTruthy();
    expect(requests).toEqual(["", "fixture:2"]);
    // An unchanged poll still lets the reader open an old version.
    await user.click(screen.getByRole("button", { name: "版本：v2" }));
    await user.click(await screen.findByRole("menuitem", { name: /^v1/ }));
    const shown = await frame();
    expect(shown.getAttribute("src")).toContain("/versions/1/view");
    addVersion(store, "page_prd", { note: "加一版" });
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    await waitFor(async () => expect((await frame()).getAttribute("src")).toContain("/versions/3/view"));
    expect(requests).toEqual(["", "fixture:2", "fixture:2"]);
    // The next poll uses the history key for the newly saved version.
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    await waitFor(() => expect(requests.at(-1)).toBe("fixture:3"));
  });

  it("shows the reader's own new version at once and points at what changed", async () => {
    render(<PageTab pageId="page_prd" />);
    await frame();
    await fromFrame({ type: "anas:scrolled", y: 640 });
    addVersion(store, "page_prd", {
      via: { kind: "claude-code", name: "办公电脑" },
      note: "把按钮改小",
      changed: [4321],
    });
    await waitFor(
      async () =>
        expect((await frame()).getAttribute("src")).toBe(
          "/api/v1/workspace/pages/page_prd/versions/3/view?highlight=4321&scroll=640",
        ),
      { timeout: 6_000 },
    );
    expect(screen.queryByText(/保存了 v3/)).toBeNull();
  });

  it("announces another member's version and shows it when asked", async () => {
    const user = userEvent.setup();
    render(<PageTab pageId="page_prd" />);
    await frame();
    await fromFrame({ type: "anas:scrolled", y: 640 });
    addVersion(store, "page_prd", {
      savedBy: other,
      via: { kind: "codex", name: "笔记本" },
      note: "表格加一列",
      changed: [2048],
    });
    const notice = await screen.findByText("bob 经 笔记本 保存了 v3：表格加一列", undefined, { timeout: 6_000 });
    expect((await frame()).getAttribute("src")).toContain("/versions/2/view");
    await user.click(within(notice.parentElement as HTMLElement).getByRole("button", { name: "查看" }));
    // Shown, it points at what bob's agent changed, as the reader's own version does.
    expect((await frame()).getAttribute("src")).toBe(
      "/api/v1/workspace/pages/page_prd/versions/3/view?highlight=2048&scroll=640",
    );
    // Two versions on, the last one's changes are not all that changed: it keeps the reader's place instead.
    addVersion(store, "page_prd", { savedBy: other, note: "改标题", changed: [100] });
    addVersion(store, "page_prd", { savedBy: other, note: "改表格", changed: [4096] });
    const later = await screen.findByText(/保存了 v5：改表格$|上传了 v5：改表格$/, undefined, { timeout: 6_000 });
    await user.click(within(later.parentElement as HTMLElement).getByRole("button", { name: "查看" }));
    expect((await frame()).getAttribute("src")).toBe("/api/v1/workspace/pages/page_prd/versions/5/view?scroll=640");
  });

  it("opens the version an agent's receipt links to, with what that save changed marked", async () => {
    addVersion(store, "page_prd", {
      via: { kind: "claude-code", name: "办公电脑" },
      note: "把按钮改小",
      changed: [4321],
    });
    addVersion(store, "page_prd", { savedBy: other, note: "改标题", changed: [100] });
    render(<PageTab pageId="page_prd" version={3} />);
    expect((await frame()).getAttribute("src")).toBe("/api/v1/workspace/pages/page_prd/versions/3/view?highlight=4321");
    // An older version than the latest, it says so as the version menu's do.
    expect(await screen.findByText(/^正在看 v3/)).toBeTruthy();
  });

  it("opens the latest version when a link names one the page does not have", async () => {
    render(<PageTab pageId="page_prd" version={9} />);
    expect((await frame()).getAttribute("src")).toBe("/api/v1/workspace/pages/page_prd/versions/2/view");
  });

  it("opens an older version from the version menu and says so in a notice the member can close", async () => {
    const user = userEvent.setup();
    render(<PageTab pageId="page_prd" />);
    await frame();
    await fromFrame({ type: "anas:scrolled", y: 900 });
    await user.click(screen.getByRole("button", { name: "版本：v2" }));
    await user.click(await screen.findByRole("menuitem", { name: /^v1/ }));
    // The older version opens where the member was reading.
    expect((await frame()).getAttribute("src")).toBe("/api/v1/workspace/pages/page_prd/versions/1/view?scroll=900");
    const notice = await screen.findByText(/^正在看 v1/);
    expect(within(notice.parentElement as HTMLElement).getByRole("button", { name: "看最新" })).toBeTruthy();
    // Picking hides it, so that it covers nothing the member may pick.
    await fromFrame({ type: "anas:ready", blocked: [] });
    await user.click(screen.getByRole("button", { name: "选取" }));
    expect(screen.queryByText(/^正在看 v1/)).toBeNull();
    await user.click(screen.getByRole("button", { name: "选取" }));
    await user.click(
      within((await screen.findByText(/^正在看 v1/)).parentElement as HTMLElement).getByRole("button", {
        name: "关闭提示",
      }),
    );
    expect(screen.queryByText(/^正在看 v1/)).toBeNull();
    // The version in the bar still says it.
    expect(screen.getByRole("button", { name: "版本：v1" }).textContent).toContain("旧版本");
  });

  it("records the element the member picks, with a picture of it, for their agent", async () => {
    const user = userEvent.setup();
    render(<PageTab pageId="page_prd" />);
    const pick = await screen.findByRole("button", { name: "选取" });
    await fromFrame({ type: "anas:ready", blocked: [] });
    const toFrame = vi.spyOn((await frame()).contentWindow as Window, "postMessage");
    const picked: FromFrame = {
      type: "anas:picked",
      at: 4321,
      generated: false,
      tag: "button",
      text: "发出分享",
      dom: '<button class="btn btn-primary">发出分享</button>',
      rect: { x: 600, y: 400, w: 96, h: 36 },
      style: { "font-size": "16px" },
      rules: [".btn", ".btn-primary"],
    };
    // The page's own script can say "picked" too; unasked, it costs nothing.
    await fromFrame(picked);
    expect(toFrame).not.toHaveBeenCalled();
    await user.click(pick);
    expect(toFrame).toHaveBeenCalledWith({ type: "anas:pick", on: true }, "*");
    await fromFrame(picked);
    await fromFrame(picked);
    expect(toFrame).toHaveBeenCalledWith({ type: "anas:pick", on: false }, "*");
    const captures = toFrame.mock.calls.filter(([message]) => (message as { type: string }).type === "anas:capture");
    expect(captures).toEqual([[{ type: "anas:capture", id: 1, rect: { x: 552, y: 352, w: 192, h: 132 } }, "*"]]);
    await fromFrame({ type: "anas:captured", id: 1, image: "data:image/jpeg;base64,/9j/4AAQ" });
    const selected = (await screen.findByText("你的 agent 能读到它")).closest('[role="status"]') as HTMLElement;
    // The member sees the picture their agent gets.
    expect(selected.querySelector("img")?.getAttribute("src")).toBe("data:image/jpeg;base64,/9j/4AAQ");
    expect(store.selection).toMatchObject({
      pageId: "page_prd",
      version: 2,
      at: 4321,
      tag: "button",
      text: "发出分享",
      image: "data:image/jpeg;base64,/9j/4AAQ",
    });
    await user.click(screen.getByRole("button", { name: "清除选中" }));
    await waitFor(() => expect(store.selection).toBeUndefined());
    expect(toFrame).toHaveBeenCalledWith({ type: "anas:clear" }, "*");
  });

  it("ignores messages from anything but the page's frame", async () => {
    render(<PageTab pageId="page_prd" />);
    await frame();
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", { data: { type: "anas:error", message: "伪造" }, origin: "null", source: window }),
      );
    });
    expect(screen.queryByText(/伪造/)).toBeNull();
  });

  it("says which outside resources the page could not load and which script failed", async () => {
    const user = userEvent.setup();
    render(<PageTab pageId="page_prd" />);
    await fromFrame({
      type: "anas:ready",
      blocked: [{ uri: "https://cdn.example.com/a.css", directive: "style-src-elem" }],
    });
    await fromFrame({ type: "anas:blocked", uri: "https://img.example.com/x.png", directive: "img-src" });
    // Picking an element fetches the image again for its picture: still one address.
    await fromFrame({ type: "anas:blocked", uri: "https://img.example.com/x.png", directive: "connect-src" });
    await fromFrame({ type: "anas:error", message: "SecurityError: localStorage" });
    // Each is a mark in the bar that opens its list.
    await user.click(screen.getByRole("button", { name: "2 项外网资源未加载" }));
    expect(screen.getAllByText("https://img.example.com/x.png")).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "页面脚本出错" }));
    expect(screen.getByText("SecurityError: localStorage")).toBeTruthy();
  });

  it("says so when the page is deleted while it is open, and shows it again once it is restored", async () => {
    render(<PageTab pageId="page_prd" />);
    await frame();
    const [page] = store.pages;
    store.pages = [];
    expect(await screen.findByText("这个页面已被删除", undefined, { timeout: 6_000 })).toBeTruthy();
    expect(screen.queryByTitle(/^页面：/)).toBeNull();
    // Taken back out of the trash (撤销 on the deleter's toast), it comes back.
    store.pages = [page];
    expect(await screen.findByTitle("页面：家庭相册分享 PRD", undefined, { timeout: 6_000 })).toBeTruthy();
    expect(screen.queryByText("这个页面已被删除")).toBeNull();
  });

  it("empties itself when an administrator takes the member out", async () => {
    render(<PageTab pageId="page_prd" />);
    await frame();
    server.use(
      http.get("/api/v1/workspace/pages/{pageId}", ({ response }) =>
        response(403).json(apiError("workspace_forbidden")),
      ),
    );
    expect(await screen.findByText("管理员没有让你使用共享工作区", undefined, { timeout: 6_000 })).toBeTruthy();
    expect(screen.queryByTitle(/^页面：/)).toBeNull();
  });

  it("asks a visitor who is not signed in to sign in on the desktop", async () => {
    server.use(http.get("/api/v1/session", ({ response }) => response(401).json(apiError("authentication_required"))));
    render(<PageTab pageId="page_prd" />);
    expect(await screen.findByText("请先登录 A-NAS 桌面")).toBeTruthy();
    expect(screen.getByRole("link", { name: "打开桌面" }).getAttribute("href")).toBe("/");
    expect(screen.queryByTitle(/^页面：/)).toBeNull();
  });

  it("closes itself on the device's own screen, which has no browser bar", async () => {
    const user = userEvent.setup();
    deviceScreen();
    const close = vi.spyOn(window, "close").mockImplementation(() => undefined);
    render(<PageTab pageId="page_prd" />);
    await frame();
    await user.click(screen.getByRole("button", { name: "关闭" }));
    expect(close).toHaveBeenCalled();
  });

  it("keeps the device screen's screen saver, which the page's own messages do not put off", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    deviceScreen();
    render(<PageTab pageId="page_prd" />);
    await frame();
    // The page's scripts can say it scrolled as often as they like: the
    // screen saver, then the black screen set at ten minutes, still come.
    const minutes = Math.ceil(localConsoleScreenSaverIdleMs / 60_000) + 10;
    for (let minute = 0; minute < minutes; minute++) {
      await fromFrame({ type: "anas:scrolled", y: minute * 10 });
      await act(() => vi.advanceTimersByTimeAsync(60_000));
    }
    expect(await screen.findByRole("dialog", { name: "息屏" })).toBeTruthy();
  });
});
