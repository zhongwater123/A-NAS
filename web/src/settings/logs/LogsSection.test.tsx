import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Session } from "../../api.generated";
import { type LogsOptions, logsHandlers } from "../../test/handlers/logs";
import { http, server } from "../../test/server";
import type { ActivityEvent, SystemLogEntry } from "./api";
import { forgetRememberedFilters } from "./common";
import { LogsSection } from "./LogsSection";

const admin: Session = {
  csrfToken: "csrf",
  expiresAt: "2026-10-12T22:00:00Z",
  user: {
    id: "user:owner",
    username: "owner",
    role: "admin",
    status: "active",
    createdAt: "2026-10-01T00:00:00Z",
    mustChangePassword: false,
  },
};
const member: Session = {
  ...admin,
  user: {
    id: "user:alice",
    username: "alice",
    role: "member",
    status: "active",
    createdAt: "2026-10-01T00:00:00Z",
    mustChangePassword: false,
  },
};
const alice = { id: "user:alice", username: "alice" };
const owner = { id: "user:owner", username: "owner" };

const today = (hours: number, minutes = 0) => new Date(new Date().setHours(hours, minutes, 0, 0)).toISOString();

const activity: ActivityEvent[] = [
  {
    id: "audit:9",
    occurredAt: today(0, 9),
    category: "session",
    action: "session.sign_in_failed",
    resourceType: "user",
    detail: '{"via":"lan","address":"172.18.45.99","username":"root","reason":"unknown_user"}',
  },
  {
    id: "audit:8",
    occurredAt: today(0, 8),
    category: "file",
    action: "file.uploaded",
    actor: alice,
    resourceType: "file",
    resourceId: "entry:3",
    detail: "c.jpg",
    space: { id: "space:shared", kind: "shared" },
  },
  {
    id: "audit:7",
    occurredAt: today(0, 7),
    category: "file",
    action: "file.uploaded",
    actor: alice,
    resourceType: "file",
    resourceId: "entry:2",
    detail: "b.jpg",
    space: { id: "space:shared", kind: "shared" },
  },
  {
    id: "audit:6",
    occurredAt: today(0, 6),
    category: "file",
    action: "file.uploaded",
    actor: alice,
    resourceType: "file",
    resourceId: "entry:1",
    detail: "a.jpg",
    space: { id: "space:shared", kind: "shared" },
  },
  {
    id: "audit:5",
    occurredAt: today(0, 5),
    category: "file",
    action: "file.uploaded",
    actor: alice,
    resourceType: "file",
    redacted: true,
    space: { id: "space:alice", kind: "private", owner: alice },
  },
  {
    id: "audit:4",
    occurredAt: today(0, 4),
    category: "session",
    action: "session.signed_in",
    actor: alice,
    subject: alice,
    resourceType: "user",
    resourceId: "user:alice",
    detail: '{"via":"lan","address":"172.18.45.20"}',
  },
];

const older: ActivityEvent = {
  id: "audit:1",
  occurredAt: "2026-01-05T08:00:00Z",
  category: "account",
  action: "user.created",
  actor: owner,
  subject: alice,
  resourceType: "user",
  resourceId: "user:alice",
  detail: "member",
};

const logLine = (cursor: string, minutes: number, overrides: Partial<SystemLogEntry> = {}): SystemLogEntry => ({
  cursor,
  time: today(0, minutes),
  service: "api",
  unit: "anas-api.service",
  level: "info",
  message: "A-NAS API listening",
  pid: 671,
  ...overrides,
});

const systemLines = [
  logLine("s=1;i=3", 30, {
    service: "photos",
    unit: "anas-photos.service",
    level: "error",
    message: "photo reconciliation failed",
    fields: { error: "read-only file system" },
  }),
  logLine("s=1;i=2", 20, { level: "warning", message: "photo service unreachable" }),
  logLine("s=1;i=1", 10),
];

// serve answers both logs from options, with both accounts in the member
// filter; it returns the queries of the reads.
function serve(options: Omit<LogsOptions, "users"> = {}) {
  const { handlers, sent } = logsHandlers({ users: [admin.user, member.user], ...options });
  server.use(...handlers);
  return sent;
}

// sentence matches the element that holds text whole, as a row's one-line
// description does, not the parts it is built from.
const sentence = (text: string) => (_: string, element: Element | null) =>
  element?.textContent === text && !Array.from(element.children).some((child) => child.textContent === text);

function captureDownloads() {
  const blobs: Blob[] = [];
  URL.createObjectURL ??= () => "blob:test";
  URL.revokeObjectURL ??= () => {};
  vi.spyOn(URL, "createObjectURL").mockImplementation((file) => {
    if (!("arrayBuffer" in file)) throw new Error("expected a log file");
    blobs.push(file);
    return "blob:export";
  });
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  return { blobs, click };
}

beforeEach(() => forgetRememberedFilters());
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("activity log", () => {
  it("shows a day-grouped timeline with merged uploads, hidden names and details", async () => {
    serve({ activity: () => ({ items: activity, scope: "all" }) });
    const user = userEvent.setup();
    render(<LogsSection session={admin} />);
    expect(screen.getByRole("heading", { name: "日志" })).toBeTruthy();
    const todayRegion = await screen.findByRole("region", { name: /^今天/ });
    const rows = within(todayRegion).getAllByRole("listitem");
    const sentences = [
      "有人尝试以root登录，失败",
      "alice上传了 3 个文件",
      "alice在个人空间上传了 1 个文件",
      "alice登录了",
    ];
    expect(rows).toHaveLength(sentences.length);
    rows.forEach((row, index) => expect(within(row).getByText(sentence(sentences[index]))).toBeTruthy());
    expect(rows[0].textContent).toContain("账号不存在 · 局域网 · 172.18.45.99");
    expect(rows[1].textContent).toContain("c.jpg、b.jpg、a.jpg");
    expect(rows[2].textContent).not.toContain(".pdf");

    await user.click(within(rows[2]).getByRole("button"));
    expect(within(rows[2]).getByText("其他成员个人空间中的内容，名称已隐藏")).toBeTruthy();
    await user.click(within(rows[1]).getByRole("button", { expanded: false }));
    const items = within(rows[1]).getAllByRole("button", { expanded: false });
    await user.click(items[0]);
    expect(within(rows[1]).getByText("entry:3")).toBeTruthy();
    expect(within(rows[1]).getByText("file.uploaded")).toBeTruthy();
  });

  it("filters by category, account and text and pages back with the cursor", async () => {
    const sent = serve({
      activity: (params) =>
        params.get("before")
          ? { items: [older], scope: "all" }
          : {
              items: activity.filter((item) => !params.get("category") || item.category === params.get("category")),
              next: params.get("category") ? undefined : "cursor-1",
              scope: "all",
            },
    });
    const user = userEvent.setup();
    render(<LogsSection session={admin} />);
    await screen.findByRole("region", { name: /^今天/ });

    await user.click(screen.getByRole("button", { name: "加载更早的记录" }));
    expect(await screen.findByText("没有更早的记录了")).toBeTruthy();
    expect(sent.activity.at(-1)?.get("before")).toBe("cursor-1");
    // Anchored: today's heading "今天 · 11月5日" contains "1月5日" too.
    expect(screen.getByRole("region", { name: /^(2026年)?1月5日/ }).textContent).toContain("添加了成员");

    await user.click(screen.getByRole("radio", { name: "登录" }));
    await waitFor(() => expect(sent.activity.at(-1)?.get("category")).toBe("session"));
    await user.selectOptions(screen.getByRole("combobox", { name: "成员" }), "alice");
    await waitFor(() => expect(sent.activity.at(-1)?.get("actor")).toBe("user:alice"));
    await user.selectOptions(screen.getByRole("combobox", { name: "时间范围" }), "近 7 天");
    await waitFor(() => expect(sent.activity.at(-1)?.get("since")).toBeTruthy());
    await user.type(screen.getByRole("searchbox", { name: "搜索活动记录" }), "172.18");
    await waitFor(() => expect(sent.activity.at(-1)?.get("q")).toBe("172.18"));
  });

  it("says which kinds of records could not be read and offers to clear filters when empty", async () => {
    serve({
      activity: (params) => ({
        items: params.get("category") ? [] : activity.slice(-1),
        scope: "all",
        unavailable: ["photo"],
      }),
    });
    const user = userEvent.setup();
    render(<LogsSection session={admin} />);
    expect(await screen.findByText("相册的活动暂时无法读取，其余记录照常显示。")).toBeTruthy();
    await user.click(screen.getByRole("radio", { name: "存储" }));
    expect(await screen.findByRole("heading", { name: "没有符合条件的记录" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "清除筛选" }));
    expect(screen.getByRole("radio", { name: "全部" }).getAttribute("aria-checked")).toBe("true");
  });

  it("stops automatic pagination on error and lets the reader retry manually", async () => {
    const observe = vi.fn();
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        observe = observe;
        disconnect() {}
      },
    );
    let fail = true;
    serve({
      activity: (query) => {
        if (!query.has("before")) return { items: [activity[0]], next: "page-2", scope: "all" };
        return fail ? new Error("activity filters are invalid") : { items: [older], scope: "all" };
      },
    });
    const user = userEvent.setup();
    render(<LogsSection session={admin} />);
    await waitFor(() => expect(observe).toHaveBeenCalledTimes(1));
    await user.click(screen.getByRole("button", { name: "加载更早的记录" }));
    await screen.findByText(/无法读取活动记录/);
    expect(observe).toHaveBeenCalledTimes(1);
    fail = false;
    await user.click(screen.getByRole("button", { name: "加载更早的记录" }));
    await screen.findByText("没有更早的记录了");
  });

  it("keeps the lower time bound and all unavailable sources across history pages, then resets on refresh", async () => {
    let refreshed = false;
    const sent = serve({
      activity: (params) =>
        params.has("before")
          ? { items: [older], unavailable: ["family"], scope: "all" }
          : { items: [activity[0]], next: "older", unavailable: refreshed ? [] : ["photo"], scope: "all" },
    });
    const user = userEvent.setup();
    render(<LogsSection session={admin} />);
    await screen.findByRole("region", { name: /^今天/ });
    await user.selectOptions(screen.getByRole("combobox", { name: "时间范围" }), "近 1 小时");
    await screen.findByRole("region", { name: /^今天/ });
    const since = sent.activity.at(-1)?.get("since");
    expect(since).toBeTruthy();
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    await user.click(screen.getByRole("button", { name: "加载更早的记录" }));
    await screen.findByText("没有更早的记录了");
    expect(sent.activity.at(-1)?.get("since")).toBe(since);
    expect(screen.getByText("相册、家庭中心的活动暂时无法读取，其余记录照常显示。")).toBeTruthy();
    refreshed = true;
    await user.click(screen.getByRole("button", { name: "刷新活动记录" }));
    await waitFor(() => expect(screen.queryByText(/的活动暂时无法读取/)).toBeNull());
    expect(sent.activity.at(-1)?.get("since")).not.toBe(since);
  });

  it("exports the filtered records as CSV that Excel opens", async () => {
    serve({
      activity: (params) =>
        params.get("before")
          ? { items: [older], scope: "all" }
          : { items: activity, next: "cursor-1", scope: "all", unavailable: ["photo"] },
    });
    const { blobs } = captureDownloads();
    const user = userEvent.setup();
    render(<LogsSection session={admin} />);
    await screen.findByRole("region", { name: /^今天/ });
    await user.click(screen.getByRole("button", { name: "导出" }));
    expect(await screen.findByText("已导出 7 条记录。部分页面未能读取相册的活动。")).toBeTruthy();
    expect([...new Uint8Array(await blobs[0].arrayBuffer()).slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const csv = await blobs[0].text();
    expect(csv).toContain('"时间","类别","成员","描述","来源","操作代码","对象类型","对象 ID","记录 ID"');
    expect(csv).toContain('"有人尝试以 root 登录，失败"');
    expect(csv).toContain('"user.created"');
  });

  it("shows members only their own activity, without the service logs", async () => {
    const sent = serve({ activity: () => ({ items: activity.slice(-1), scope: "self" }) });
    render(<LogsSection session={member} />);
    expect(screen.getByRole("heading", { name: "我的活动" })).toBeTruthy();
    expect(await screen.findByText("你")).toBeTruthy();
    expect(screen.queryByRole("tablist")).toBeNull();
    expect(screen.queryByRole("combobox", { name: "成员" })).toBeNull();
    expect(sent.users).toBe(0);
    expect(sent.systemLogs).toHaveLength(0);
  });

  it("opens on sign-ins when asked from My account", async () => {
    const sent = serve({ activity: () => ({ items: [], scope: "all" }) });
    render(<LogsSection session={admin} preset={{ category: "session", id: 1 }} />);
    await waitFor(() => expect(sent.activity.at(-1)?.get("category")).toBe("session"));
    expect(screen.getByRole("radio", { name: "登录" }).getAttribute("aria-checked")).toBe("true");
  });
});

describe("system log", () => {
  it("lists service lines with levels and fields and filters by level and service", async () => {
    const sent = serve({
      systemLogs: (params) => ({
        items: systemLines.filter((line) => params.get("level") !== "error" || line.level === "error"),
        next: "s=1;i=1",
        dataSource: "simulated",
      }),
    });
    const user = userEvent.setup();
    render(<LogsSection session={admin} />);
    await user.click(screen.getByRole("tab", { name: "系统日志" }));
    const log = await screen.findByRole("log", { name: "系统日志" });
    const lines = within(log).getAllByRole("listitem");
    expect(lines.map((line) => within(line).getByText(/^(错误|警告|信息|调试)$/).textContent)).toEqual([
      "错误",
      "警告",
      "信息",
    ]);
    expect(lines[0].textContent).toContain("相册服务");
    expect(lines[0].textContent).toContain("error=read-only file system");
    expect(screen.getByText("模拟数据")).toBeTruthy();

    await user.click(within(lines[0]).getByRole("button"));
    expect(within(lines[0]).getByText("anas-photos.service")).toBeTruthy();
    expect(within(lines[0]).getByText("s=1;i=3")).toBeTruthy();

    await user.click(screen.getByRole("radio", { name: "仅错误" }));
    await waitFor(() =>
      expect(within(screen.getByRole("log", { name: "系统日志" })).getAllByRole("listitem")).toHaveLength(1),
    );
    expect(sent.systemLogs.at(-1)?.get("level")).toBe("error");
    await user.selectOptions(screen.getByRole("combobox", { name: "服务" }), "相册服务");
    await waitFor(() => expect(sent.systemLogs.at(-1)?.get("service")).toBe("photos"));
  });

  it("keeps the focused row and does not format its siblings until the local day changes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 11, 10, 23, 59, 59));
    const selected = logLine("selected", 0, {
      time: new Date(2026, 11, 10, 23, 30, 10, 456).toISOString(),
      message: "selected synthetic line",
    });
    const sibling = logLine("sibling", 0, {
      time: new Date(2026, 11, 10, 22, 15, 30, 789).toISOString(),
      message: "nearby synthetic line",
    });
    const sent = serve({ systemLogs: () => ({ items: [selected, sibling], dataSource: "simulated" }) });
    const user = userEvent.setup();
    render(<LogsSection session={admin} />);
    await user.click(screen.getByRole("tab", { name: "系统日志" }));
    const log = await screen.findByRole("log", { name: "系统日志" });
    const selectedButton = within(log).getByRole("button", { name: /selected synthetic line/ });
    const siblingButton = within(log).getByRole("button", { name: /nearby synthetic line/ });
    const time = siblingButton.querySelector("time");
    expect(time).toHaveTextContent("今天22:15:30.789");
    expect(time).toHaveAttribute("datetime", sibling.time);
    const absolute = time?.getAttribute("title");
    const checked = vi.fn();
    const siblingMs = Date.parse(sibling.time);
    const getMilliseconds = Date.prototype.getMilliseconds;
    vi.spyOn(Date.prototype, "getMilliseconds").mockImplementation(function (this: Date) {
      if (this.getTime() === siblingMs) checked();
      return getMilliseconds.call(this);
    });

    selectedButton.focus();
    await user.keyboard("{Enter}");
    expect(selectedButton).toHaveFocus();
    expect(selectedButton).toHaveAttribute("aria-expanded", "true");
    expect(within(log).getByText("日志游标")).toBeVisible();
    expect(checked).not.toHaveBeenCalled();

    vi.setSystemTime(new Date(2026, 11, 11, 0, 0, 1));
    await user.keyboard("{Enter}");
    expect(selectedButton).toHaveFocus();
    expect(selectedButton).toHaveAttribute("aria-expanded", "false");
    expect(within(log).getByRole("button", { name: /nearby synthetic line/ })).toBe(siblingButton);
    expect(time).toHaveTextContent("12-1022:15:30.789");
    expect(time).toHaveAttribute("title", absolute);
    expect(checked).toHaveBeenCalled();
    expect(sent.systemLogs).toHaveLength(1);
  });

  it("shows a replacement entry from a refresh even if its cursor was already in the list", async () => {
    let latest = logLine("same-cursor", 30, { message: "old synthetic line", fields: { data: "before" } });
    const sent = serve({ systemLogs: () => ({ items: [latest], dataSource: "simulated" }) });
    const user = userEvent.setup();
    render(<LogsSection session={admin} />);
    await user.click(screen.getByRole("tab", { name: "系统日志" }));
    const log = await screen.findByRole("log", { name: "系统日志" });
    const button = within(log).getByRole("button", { name: /old synthetic line/ });
    await user.click(button);
    expect(button).toHaveAttribute("aria-expanded", "true");
    latest = logLine("same-cursor", 40, { message: "new synthetic line", fields: { data: "after" }, level: "warning" });
    await user.click(screen.getByRole("button", { name: "刷新系统日志" }));
    await within(log).findByRole("button", { name: /new synthetic line/ });
    expect(within(log).getByRole("button", { name: /new synthetic line/ })).toBe(button);
    expect(button).toHaveAttribute("aria-expanded", "false");
    expect(button.querySelector("time")).toHaveAttribute("datetime", latest.time);
    expect(button).toHaveTextContent("警告");
    expect(button).toHaveTextContent("data=after");
    expect(within(log).queryByText("old synthetic line")).toBeNull();
    expect(sent.systemLogs.map((q) => q.get("before"))).toEqual([null, null]);
  });

  it("continues after an empty scan and retries a failed history page at the same cursor", async () => {
    let attempts = 0;
    const sent = serve({
      systemLogs: (query) => {
        if (!query.has("before"))
          return { items: [], next: "scan-1", scannedThrough: today(0, 20), dataSource: "live" };
        if (++attempts === 1) return new Error("temporarily unavailable");
        return { items: systemLines, dataSource: "live" };
      },
    });
    const user = userEvent.setup();
    render(<LogsSection session={admin} />);
    await user.click(screen.getByRole("tab", { name: "系统日志" }));
    await screen.findByText(/已检查到/);
    expect(screen.queryByText("暂时没有日志")).toBeNull();
    expect((screen.getByRole("button", { name: "导出" }) as HTMLButtonElement).disabled).toBe(false);
    await user.click(screen.getByRole("button", { name: "加载更早的日志" }));
    await user.click(await screen.findByRole("button", { name: "重试" }));
    await screen.findByText("已到最早的日志");
    expect(within(screen.getByRole("log")).getAllByRole("listitem")).toHaveLength(3);
    expect(sent.systemLogs.map((query) => query.get("before"))).toEqual([null, "scan-1", "scan-1"]);
  });

  it("exports matching lines beyond an empty scan with the selected service and a fixed time bound", async () => {
    const now = Date.now();
    let elapsed = 0;
    vi.spyOn(Date, "now").mockImplementation(() => now + elapsed);
    const { blobs, click } = captureDownloads();
    const sent = serve({
      systemLogs: (query) => {
        if (!query.has("before")) {
          if (query.get("limit") === "500") elapsed = 60_000;
          return { items: [], next: "search-older", scannedThrough: today(0, 20), dataSource: "live" };
        }
        return { items: [systemLines[0]], dataSource: "live" };
      },
    });
    const user = userEvent.setup();
    render(<LogsSection session={admin} />);
    await user.click(screen.getByRole("tab", { name: "系统日志" }));
    await user.selectOptions(screen.getByRole("combobox", { name: "服务" }), "相册服务");
    await user.selectOptions(screen.getByRole("combobox", { name: "时间范围" }), "近 1 小时");
    await screen.findByText(/已检查到/);
    await user.click(screen.getByRole("button", { name: "导出" }));
    await screen.findByText("已导出 1 行日志。");
    const pages = sent.systemLogs.filter((query) => query.get("limit") === "500");
    expect(pages.map((p) => p.get("before"))).toEqual([null, "search-older"]);
    expect(pages.map((p) => p.get("service"))).toEqual(["photos", "photos"]);
    expect(pages[0].get("since")).toBeTruthy();
    expect(pages[1].get("since")).toBe(pages[0].get("since"));
    expect(await blobs[0].text()).toContain('photo reconciliation failed error="read-only file system"');
    expect(click).toHaveBeenCalledTimes(1);
  });

  it.each(["取消导出", "切换分页", "更换筛选"])(
    "aborts a pending export on %s without downloading a partial file",
    async (action) => {
      serve();
      let requestSignal: AbortSignal | undefined;
      let release!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      server.use(
        http.get("/api/v1/system-logs", async ({ request, response }) => {
          if (new URL(request.url).searchParams.get("limit") === "500") {
            requestSignal = request.signal;
            await pending;
          }
          return response(200).json({ items: systemLines, dataSource: "live" });
        }),
      );
      // Downloads work here, so a download the abort missed would show.
      const { click } = captureDownloads();
      const user = userEvent.setup();
      render(<LogsSection session={admin} />);
      await user.click(screen.getByRole("tab", { name: "系统日志" }));
      await screen.findByRole("log");
      await user.click(screen.getByRole("button", { name: "导出" }));
      await waitFor(() => expect(requestSignal).toBeDefined());
      if (action === "切换分页") await user.click(screen.getByRole("tab", { name: "活动记录" }));
      else if (action === "更换筛选") await user.click(screen.getByRole("radio", { name: "仅错误" }));
      else await user.click(screen.getByRole("button", { name: "取消导出" }));
      await waitFor(() => expect(requestSignal?.aborted).toBe(true));
      await act(async () => {
        release();
      });
      expect(click).not.toHaveBeenCalled();
      expect(screen.queryByRole("button", { name: "取消导出" })).toBeNull();
    },
  );

  it("follows past unmatched lines from where the last read stopped and keeps older history", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const sent = serve({
      systemLogs: (query) => {
        switch (query.get("after") ?? query.get("before")) {
          case null:
            return { items: [], next: "scan-1", scannedThrough: today(0, 20), latest: "head-1", dataSource: "live" };
          case "scan-1":
            return { items: [], next: "scan-2", scannedThrough: today(0, 10), dataSource: "live" };
          case "scan-2":
            return { items: systemLines, dataSource: "live" };
          case "head-1":
            return { items: [], latest: "head-2", dataSource: "live" };
          case "head-2":
            return { items: [logLine("s=1;i=9", 50, { message: "new line" })], latest: "s=1;i=9", dataSource: "live" };
          default:
            return { items: [], dataSource: "live" };
        }
      },
    });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(<LogsSection session={admin} />);
    await user.click(screen.getByRole("tab", { name: "系统日志" }));
    await user.click(await screen.findByRole("button", { name: "加载更早的日志" }));
    await waitFor(() => expect(sent.systemLogs.at(-1)?.get("before")).toBe("scan-1"));
    await user.click(screen.getByRole("switch", { name: "实时" }));
    // Each read waits for the one before it, so time moves on until two have run.
    for (let tick = 0; tick < 10 && !screen.queryByText("new line"); tick++)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
    expect(screen.getByText("new line")).toBeTruthy();
    const follows = sent.systemLogs.filter((query) => query.has("after")).map((query) => query.get("after"));
    expect(follows.slice(0, 2)).toEqual(["head-1", "head-2"]);
    await user.click(screen.getByRole("button", { name: "加载更早的日志" }));
    await screen.findByText("已到最早的日志");
    expect(within(screen.getByRole("log")).getAllByRole("listitem")).toHaveLength(4);
    expect(sent.systemLogs.filter((query) => !query.has("after")).map((query) => query.get("before"))).toEqual([
      null,
      "scan-1",
      "scan-2",
    ]);
  });

  it.each([false, true])("keeps a history retry during a live read (overflow = %s)", async (overflow) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let attempts = 0;
    const sent = serve({
      systemLogs: (query) => {
        if (query.has("after"))
          return {
            items: [logLine("s=1;i=4", 40, { message: "new arrival" })],
            latest: "s=1;i=4",
            overflow,
            dataSource: "live",
          };
        if (!query.has("before")) return { items: systemLines, latest: "s=1;i=3", next: "older", dataSource: "live" };
        if (++attempts === 1) return new Error("temporarily unavailable");
        return { items: [], dataSource: "live" };
      },
    });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(<LogsSection session={admin} />);
    await user.click(screen.getByRole("tab", { name: "系统日志" }));
    await user.click(await screen.findByRole("button", { name: "加载更早的日志" }));
    await screen.findByRole("button", { name: "重试" });
    await user.click(screen.getByRole("switch", { name: "实时" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    await waitFor(() => expect(sent.systemLogs.at(-1)?.get("after")).toBe("s=1;i=3"));
    if (!overflow) await screen.findByText("new arrival");
    await user.click(screen.getByRole("button", { name: "重试" }));
    await screen.findByText("已到最早的日志");
    expect(sent.systemLogs.filter((q) => q.has("before")).map((q) => q.get("before"))).toEqual(["older", "older"]);
    if (!overflow) expect(screen.getByText("new arrival")).toBeTruthy();
  });

  it("follows new lines while live is on", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let newer = false;
    const sent = serve({
      systemLogs: (params) =>
        params.get("after")
          ? newer
            ? {
                items: [logLine("s=1;i=4", 40, { message: "media library rescanned" })],
                latest: "s=1;i=4",
                dataSource: "live",
              }
            : { items: [], dataSource: "live" }
          : { items: systemLines, latest: "s=1;i=3", dataSource: "live" },
    });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const { container } = render(
      <div data-window-id="settings">
        <LogsSection session={admin} />
      </div>,
    );
    await user.click(screen.getByRole("tab", { name: "系统日志" }));
    await screen.findByRole("log", { name: "系统日志" });
    await user.click(screen.getByRole("switch", { name: "实时" }));
    const frame = container.querySelector("[data-window-id]")!;
    await act(async () => frame.setAttribute("hidden", ""));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10000);
    });
    expect(sent.systemLogs).toHaveLength(1);
    await act(async () => frame.removeAttribute("hidden"));
    newer = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    await waitFor(() =>
      expect(within(screen.getByRole("log", { name: "系统日志" })).getAllByRole("listitem")).toHaveLength(4),
    );
    expect(sent.systemLogs.at(-1)?.get("after")).toBe("s=1;i=3");
    const [first, ...earlier] = within(screen.getByRole("log", { name: "系统日志" })).getAllByRole("listitem");
    expect(first.textContent).toContain("media library rescanned");
    // A new line flashes as it arrives; the lines already shown do not. (jsdom
    // keeps the animation shorthand as written and fills no longhands.)
    const animation = (line: HTMLElement) => getComputedStyle(line).getPropertyValue("animation");
    expect(animation(first)).toContain("lg-fresh");
    for (const line of earlier) expect(animation(line)).not.toContain("lg-fresh");
    expect(screen.getByText("实时跟随中")).toBeTruthy();
  });

  it("reports a Host Agent that cannot be reached and retries", async () => {
    let failing = true;
    serve({
      systemLogs: () =>
        failing ? new Error("system logs cannot be read right now") : { items: systemLines, dataSource: "live" },
    });
    const user = userEvent.setup();
    render(<LogsSection session={admin} />);
    await user.click(screen.getByRole("tab", { name: "系统日志" }));
    expect(await screen.findByText(/无法读取系统日志/)).toBeTruthy();
    failing = false;
    await user.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByRole("log", { name: "系统日志" })).toBeTruthy();
    expect(screen.queryByText("模拟数据")).toBeNull();
  });
});
