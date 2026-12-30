import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { deferred } from "../../test/deferred";
import { session } from "../../test/fixtures";
import { type LogsOptions, logsHandlers } from "../../test/handlers/logs";
import { http, server } from "../../test/server";
import { fixToday } from "../../test/today";
import type { ActivityEvent, SystemLogEntry } from "./api";
import { forgetRememberedFilters } from "./common";
import { LogsSection } from "./LogsSection";

fixToday();
beforeEach(forgetRememberedFilters);
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const alice = { id: "user:alice", username: "alice" };
const admin = session();
const member = session({ ...alice, role: "member" });

const today = (minutes: number) => new Date(2026, 9, 12, 0, minutes).toISOString();

const uploaded = (id: number, name: string): ActivityEvent => ({
  id: `audit:${id}`,
  occurredAt: today(id),
  category: "file",
  action: "file.uploaded",
  actor: alice,
  resourceType: "file",
  resourceId: `entry:${id}`,
  detail: name,
  space: { id: "space:shared", kind: "shared" },
});

const failedSignIn: ActivityEvent = {
  id: "audit:9",
  occurredAt: today(9),
  category: "session",
  action: "session.sign_in_failed",
  resourceType: "user",
  detail: '{"via":"lan","address":"172.18.45.99","username":"root","reason":"unknown_user"}',
};
const signedIn: ActivityEvent = {
  id: "audit:4",
  occurredAt: today(4),
  category: "session",
  action: "session.signed_in",
  actor: alice,
  subject: alice,
  resourceType: "user",
};
const hiddenUpload: ActivityEvent = {
  ...uploaded(5, ""),
  detail: undefined,
  resourceId: undefined,
  redacted: true,
  space: { id: "space:alice", kind: "private", owner: alice },
};
const activity = [
  failedSignIn,
  uploaded(8, "c.jpg"),
  uploaded(7, "b.jpg"),
  uploaded(6, "a.jpg"),
  hiddenUpload,
  signedIn,
];
const older: ActivityEvent = {
  id: "audit:1",
  occurredAt: "2026-01-05T08:00:00Z",
  category: "account",
  action: "user.created",
  actor: { id: "user:owner", username: "owner" },
  subject: alice,
  resourceType: "user",
  detail: "member",
};

const logLine = (cursor: string, minutes: number, overrides: Partial<SystemLogEntry> = {}): SystemLogEntry => ({
  cursor,
  time: today(minutes),
  service: "api",
  unit: "anas-api.service",
  level: "info",
  message: "A-NAS API listening",
  ...overrides,
});
const systemLines = [
  logLine("line-3", 30, {
    service: "photos",
    unit: "anas-photos.service",
    level: "error",
    message: "photo reconciliation failed",
    fields: { error: "read-only file system" },
  }),
  logLine("line-2", 20, { level: "warning", message: "photo service unreachable" }),
  logLine("line-1", 10),
];

// serve answers both logs from options, with both accounts in the member
// filter; it returns the queries of the reads.
function serve(options: Omit<LogsOptions, "users"> = {}) {
  const { handlers, sent } = logsHandlers({ users: [admin.user, member.user], ...options });
  server.use(...handlers);
  return sent;
}

async function press(name: string) {
  const button = await screen.findByRole("button", { name });
  await waitFor(() => expect(button).toBeEnabled());
  await userEvent.click(button);
}
const choose = (list: string, option: string) =>
  userEvent.selectOptions(screen.getByRole("combobox", { name: list }), option);
const lines = () => within(screen.getByRole("log", { name: "系统日志" })).getAllByRole("listitem");

async function openSystemLog() {
  const { container } = render(
    <div data-window-id="settings">
      <LogsSection session={admin} />
    </div>,
  );
  await userEvent.click(screen.getByRole("tab", { name: "系统日志" }));
  return container.firstElementChild!;
}

function captureDownloads() {
  const blobs: Blob[] = [];
  vi.stubGlobal(
    "URL",
    Object.assign(class extends URL {}, {
      createObjectURL: (blob: Blob) => `blob:${blobs.push(blob)}`,
      revokeObjectURL: () => undefined,
    }),
  );
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  return { blobs, click };
}

describe("activity log", () => {
  it("shows a day-grouped timeline with merged uploads, hidden names and details", async () => {
    serve({ activity: () => ({ items: activity, scope: "all" }) });
    render(<LogsSection session={admin} />);
    const day = await screen.findByRole("region", { name: "今天 · 10月12日 星期一" });
    const rows = within(day).getAllByRole("listitem");
    expect(rows.map((row) => row.querySelector("button")?.textContent)).toEqual([
      "有人尝试以root登录，失败登录 · 账号不存在 · 局域网 · 172.18.45.9900:09",
      "alice上传了 3 个文件文件 · 共享空间 · c.jpg、b.jpg、a.jpg00:06–00:08",
      "alice在个人空间上传了 1 个文件文件00:05",
      "alice登录了登录00:04",
    ]);

    await userEvent.click(within(rows[2]).getByRole("button"));
    expect(within(rows[2]).getByText("其他成员个人空间中的内容，名称已隐藏")).toBeVisible();
    await userEvent.click(within(rows[1]).getByRole("button"));
    await userEvent.click(within(rows[1]).getAllByRole("button", { expanded: false })[0]);
    expect(within(rows[1]).getByText("entry:8")).toBeVisible();
    expect(within(rows[1]).getByText("file.uploaded")).toBeVisible();
  });

  it("filters by category, account, time and text", async () => {
    const sent = serve({ activity: () => ({ items: activity, scope: "all" }) });
    render(<LogsSection session={admin} />);
    await userEvent.click(await screen.findByRole("radio", { name: "登录" }));
    await screen.findByRole("option", { name: "alice" });
    await choose("成员", "alice");
    await choose("时间范围", "近 7 天");
    await userEvent.type(screen.getByRole("searchbox", { name: "搜索活动记录" }), "172.18");
    await waitFor(() =>
      expect(Object.fromEntries(sent.activity.at(-1)!)).toEqual({
        limit: "50",
        category: "session",
        actor: "user:alice",
        since: new Date(2026, 9, 5, 12).toISOString().replace(".000Z", "Z"),
        q: "172.18",
      }),
    );
  });

  it("reads older pages within the same time range, and names every source that could not be read", async () => {
    let refreshed = false;
    const sent = serve({
      activity: (query) =>
        query.has("before")
          ? { items: [older], unavailable: ["family"], scope: "all" }
          : { items: activity, next: "older", unavailable: refreshed ? [] : ["photo"], scope: "all" },
    });
    render(<LogsSection session={admin} />);
    expect(await screen.findByText("相册的活动暂时无法读取，其余记录照常显示。")).toBeVisible();
    await choose("时间范围", "近 1 小时");
    await waitFor(() => expect(sent.activity.at(-1)?.has("since")).toBe(true));
    const since = sent.activity.at(-1)?.get("since");
    vi.setSystemTime(Date.now() + 60_000);
    await press("加载更早的记录");
    expect(await screen.findByText("没有更早的记录了")).toBeVisible();
    expect(sent.activity.at(-1)?.get("before")).toBe("older");
    expect(sent.activity.at(-1)?.get("since")).toBe(since);
    expect(screen.getByRole("region", { name: "1月5日 星期一" })).toHaveTextContent("你添加了成员alice");
    expect(screen.getByText("相册、家庭中心的活动暂时无法读取，其余记录照常显示。")).toBeVisible();

    refreshed = true;
    await press("刷新活动记录");
    await waitFor(() => expect(screen.queryByText(/的活动暂时无法读取/)).toBeNull());
    expect(sent.activity.at(-1)?.get("since")).not.toBe(since);
  });

  it("offers to clear the filters when nothing matches", async () => {
    serve({ activity: (query) => ({ items: query.has("category") ? [] : activity, scope: "all" }) });
    render(<LogsSection session={admin} />);
    await userEvent.click(await screen.findByRole("radio", { name: "存储" }));
    expect(await screen.findByRole("heading", { name: "没有符合条件的记录" })).toBeVisible();
    await press("清除筛选");
    expect(await screen.findByRole("region", { name: /^今天/ })).toBeVisible();
    expect(screen.getByRole("radio", { name: "全部" })).toBeChecked();
  });

  it("reads on by itself at the end of the list, but after an error only when asked", async () => {
    let reachEnd: (entries: { isIntersecting: boolean }[]) => void = () => undefined;
    const observe = vi.fn();
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        observe = observe;
        constructor(callback: typeof reachEnd) {
          reachEnd = callback;
        }
        disconnect() {}
      },
    );
    let fail = true;
    serve({
      activity: (query) => {
        if (!query.has("before")) return { items: activity, next: "older", scope: "all" };
        return fail ? new Error("activity filters are invalid") : { items: [older], scope: "all" };
      },
    });
    render(<LogsSection session={admin} />);
    await waitFor(() => expect(observe).toHaveBeenCalledTimes(1));
    act(() => reachEnd([{ isIntersecting: true }]));
    expect(await screen.findByText(/^无法读取活动记录：/)).toBeVisible();
    expect(observe).toHaveBeenCalledTimes(1);
    fail = false;
    await press("加载更早的记录");
    expect(await screen.findByText("没有更早的记录了")).toBeVisible();
    expect(screen.queryByText(/^无法读取活动记录：/)).toBeNull();
  });

  it("exports the filtered records of all pages as CSV", async () => {
    serve({
      activity: (query) =>
        query.has("before")
          ? { items: [older], scope: "all" }
          : { items: activity, next: "older", scope: "all", unavailable: ["photo"] },
    });
    const { blobs } = captureDownloads();
    render(<LogsSection session={admin} />);
    await press("导出");
    expect(await screen.findByText("已导出 7 条记录。部分页面未能读取相册的活动。")).toBeVisible();
    const csv = (await blobs[0].text()).trimEnd().split("\r\n");
    expect(csv).toHaveLength(8);
    expect(csv[0]).toContain('"时间","类别","成员","描述","来源","操作代码","对象类型","对象 ID","记录 ID"');
    expect(csv[1]).toContain(
      '"登录","","有人尝试以 root 登录，失败","账号不存在 · 局域网 · 172.18.45.99","session.sign_in_failed","user","","audit:9"',
    );
    expect(csv[7]).toContain('"账号","owner","你 添加了成员 alice","","user.created","user","","audit:1"');
  });

  it("shows members only their own activity, without the service logs", async () => {
    const sent = serve({ activity: () => ({ items: [signedIn], scope: "self" }) });
    render(<LogsSection session={member} />);
    expect(screen.getByRole("heading", { name: "我的活动" })).toBeVisible();
    expect(await screen.findByText("你")).toBeVisible();
    expect(screen.queryByRole("tablist")).toBeNull();
    expect(screen.queryByRole("combobox", { name: "成员" })).toBeNull();
    expect(sent.users).toBe(0);
    expect(sent.systemLogs).toHaveLength(0);
  });
});

describe("system log", () => {
  it("lists service lines with levels, fields and details, and filters them", async () => {
    const sent = serve({
      systemLogs: (query) => ({
        items: systemLines.filter((line) => query.get("level") !== "error" || line.level === "error"),
        dataSource: "simulated",
      }),
    });
    await openSystemLog();
    await screen.findByRole("log", { name: "系统日志" });
    expect(lines().map((line) => line.querySelector("button")?.textContent)).toEqual([
      "今天00:30:00.000错误相册服务photo reconciliation failederror=read-only file system",
      "今天00:20:00.000警告产品服务photo service unreachable",
      "今天00:10:00.000信息产品服务A-NAS API listening",
    ]);
    expect(screen.getByText("模拟数据")).toBeVisible();
    await userEvent.click(within(lines()[0]).getByRole("button"));
    expect(within(lines()[0]).getByText("anas-photos.service")).toBeVisible();
    expect(within(lines()[0]).getByText("line-3")).toBeVisible();

    await userEvent.click(screen.getByRole("radio", { name: "仅错误" }));
    await waitFor(() => expect(lines()).toHaveLength(1));
    await choose("服务", "相册服务");
    await userEvent.type(screen.getByRole("searchbox", { name: "搜索系统日志" }), "failed");
    await waitFor(() =>
      expect(Object.fromEntries(sent.systemLogs.at(-1)!)).toEqual({
        limit: "200",
        level: "error",
        service: "photos",
        q: "failed",
      }),
    );
  });

  it("says when the Host Agent cannot be reached, and reads again", async () => {
    let failing = true;
    serve({
      systemLogs: () => (failing ? new Error("unavailable") : { items: systemLines, dataSource: "live" }),
    });
    await openSystemLog();
    expect(
      await screen.findByText("无法读取系统日志：Host Agent 暂时没有响应，请确认它正在运行后重试。"),
    ).toBeVisible();
    failing = false;
    await press("重试");
    expect(await screen.findByRole("log", { name: "系统日志" })).toBeVisible();
    expect(screen.queryByText("模拟数据")).toBeNull();
  });

  it("goes on after a scan without a match, and retries a failed page where it stopped", async () => {
    let attempts = 0;
    const sent = serve({
      systemLogs: (query) => {
        if (!query.has("before")) return { items: [], next: "scan-1", scannedThrough: today(20), dataSource: "live" };
        return ++attempts === 1 ? new Error("unavailable") : { items: systemLines, dataSource: "live" };
      },
    });
    await openSystemLog();
    expect(await screen.findByText("已检查到 2026-10-12 00:20:00，更早的日志还没有检查。")).toBeVisible();
    expect(screen.queryByText("暂时没有日志")).toBeNull();
    await press("加载更早的日志");
    await press("重试");
    expect(await screen.findByText("已到最早的日志")).toBeVisible();
    expect(lines()).toHaveLength(3);
    await press("刷新系统日志");
    await waitFor(() =>
      expect(sent.systemLogs.map((query) => query.get("before"))).toEqual([null, "scan-1", "scan-1", null]),
    );
  });

  it("exports the matching lines of all pages within one time range", async () => {
    const { blobs, click } = captureDownloads();
    const sent = serve({
      systemLogs: (query) => {
        if (query.get("limit") === "500") vi.setSystemTime(Date.now() + 60_000);
        return query.has("before")
          ? { items: [systemLines[0]], dataSource: "live" }
          : { items: [], next: "older", scannedThrough: today(20), dataSource: "live" };
      },
    });
    await openSystemLog();
    await choose("服务", "相册服务");
    await choose("时间范围", "近 1 小时");
    const since = new Date(2026, 9, 12, 11).toISOString().replace(".000Z", "Z");
    await press("导出");
    expect(await screen.findByText("已导出 1 行日志。")).toBeVisible();
    const pages = sent.systemLogs.filter((query) => query.get("limit") === "500");
    expect(pages.map((page) => Object.fromEntries(page))).toEqual([
      { limit: "500", service: "photos", since },
      { limit: "500", service: "photos", since, before: "older" },
    ]);
    expect(await blobs[0].text()).toBe(
      `${today(30)} ERROR   anas-photos.service          photo reconciliation failed error="read-only file system"\n`,
    );
    expect(click).toHaveBeenCalledTimes(1);
  });

  it.each(["取消导出", "仅错误"])("saves no partial file when 「%s」 ends an export", async (name) => {
    serve();
    const { click } = captureDownloads();
    const held = deferred();
    let signal: AbortSignal | undefined;
    server.use(
      http.get("/api/v1/system-logs", async ({ request, response }) => {
        if (new URL(request.url).searchParams.get("limit") === "500") {
          signal = request.signal;
          await held.promise;
        }
        return response(200).json({ items: systemLines, dataSource: "live" });
      }),
    );
    await openSystemLog();
    await press("导出");
    await waitFor(() => expect(signal).toBeDefined());
    await userEvent.click(screen.getByText(name));
    await waitFor(() => expect(signal?.aborted).toBe(true));
    await act(async () => held.resolve());
    expect(click).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "取消导出" })).toBeNull();
  });

  it("follows new lines while the window is shown, from where the last read stopped", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let newest = systemLines;
    const sent = serve({
      systemLogs: (query) => {
        if (query.has("before")) return { items: [logLine("line-0", 5)], dataSource: "live" };
        switch (query.get("after")) {
          case null:
            return { items: newest, next: "older", latest: "head-1", dataSource: "live" };
          case "head-1":
            return { items: [], latest: "head-2", dataSource: "live" };
          case "head-2":
            return { items: [logLine("line-4", 40, { message: "new line" })], latest: "head-3", dataSource: "live" };
          default:
            // More lines than one read holds, so the list starts over.
            newest = [logLine("line-9", 50, { message: "after a burst" })];
            return { items: [], overflow: true, dataSource: "live" };
        }
      },
    });
    // Each read waits for the one before it, so time moves on until text shows.
    const follow = async (text: string) => {
      for (let tick = 0; tick < 10 && !screen.queryByText(text); tick++)
        await act(() => vi.advanceTimersByTimeAsync(5000));
      expect(lines()[0]).toHaveTextContent(text);
    };
    const frame = await openSystemLog();
    await screen.findByRole("log");
    await userEvent.click(screen.getByRole("switch", { name: "实时" }));
    await act(async () => frame.setAttribute("hidden", ""));
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(sent.systemLogs).toHaveLength(1);

    await act(async () => frame.removeAttribute("hidden"));
    await follow("new line");
    expect(sent.systemLogs.slice(1, 3).map((query) => query.get("after"))).toEqual(["head-1", "head-2"]);
    expect(screen.getByText("实时跟随中")).toBeVisible();
    // The new line flashes as it arrives; those already shown do not. (jsdom
    // keeps the animation shorthand as written and fills no longhands.)
    const flashes = lines().map((line) => getComputedStyle(line).getPropertyValue("animation").includes("lg-fresh"));
    expect(flashes).toEqual([true, false, false, false]);
    await press("加载更早的日志");
    await waitFor(() => expect(lines()).toHaveLength(5));
    expect(lines()[0]).toHaveTextContent("new line");

    await follow("after a burst");
    expect(lines()).toHaveLength(1);
  });
});
