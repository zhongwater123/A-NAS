import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { onSessionEnded, setSession } from "../api/client";
import type { Session, Volume } from "../api.generated";
import { deferred } from "../test/deferred";
import { healthyState, session } from "../test/fixtures";
import { settingsHandlers } from "../test/handlers/settings";
import { storagePlan, volume } from "../test/handlers/storage";
import { apiError, http, server } from "../test/server";
import { SettingsPanel, type SettingsSection } from "./SettingsPanel";
import type { StoragePlanSlot } from "./storagePlanSlot";

const owner = session();
const member = session({ id: "user:volume-member", role: "member" });
const hostRefresh = vi.fn(async () => undefined);
const host = { snapshot: healthyState, loading: false, refreshing: false, disconnected: false, refresh: hostRefresh };

function Settings({
  signedIn = member,
  start = "storage",
  hidden = false,
  planSlot,
}: {
  signedIn?: Session;
  start?: SettingsSection;
  hidden?: boolean;
  planSlot?: StoragePlanSlot;
}) {
  const [section, setSection] = useState(start);
  const [ownSlot] = useState<StoragePlanSlot>(() => ({}));
  return (
    <div data-window-id="settings" hidden={hidden}>
      <SettingsPanel
        session={signedIn}
        host={host}
        section={section}
        onSectionChange={setSection}
        storagePlan={planSlot ?? ownSlot}
        onUserChange={() => undefined}
        onLogout={() => undefined}
      />
    </div>
  );
}

const volumes = (...items: Volume[]) => Response.json({ items });
const failure = (status = 503, code = "state_unavailable") => Response.json(apiError(code), { status });
const usage = (used: number, props: Partial<Volume> = {}) =>
  volume({ capacityBytes: 100 * 1024 ** 3, availableBytes: (100 - used) * 1024 ** 3, ...props });
const meter = () => screen.getByRole("meter", { name: "数据卷已用空间" });
const section = (name: string | RegExp) =>
  within(screen.getByRole("navigation", { name: "设置分区" })).getByRole("button", { name });
const refresh = () => fireEvent.click(screen.getByRole("button", { name: "刷新存储状态" }));
const retry = () => fireEvent.click(screen.getByRole("button", { name: "重新读取数据卷" }));

// Only the volume endpoint is synthetic here. The real Settings panel, API
// client and Request are used. Holding the reply despite an abort proves that
// an uncancelable/late reply cannot update the panel either.
function volumeReads(answer: (n: number) => Response | Promise<Response>) {
  const signals: AbortSignal[] = [];
  const send = globalThis.fetch;
  const other: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    if (input instanceof Request && new URL(input.url).pathname === "/api/v1/volumes" && input.method === "GET") {
      signals.push(input.signal);
      return Promise.resolve(answer(signals.length));
    }
    if (input instanceof Request) other.push(input.method);
    return send(input, init);
  });
  return { signals, other };
}

function setPageHidden(hidden: boolean) {
  Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
  Object.defineProperty(document, "visibilityState", { configurable: true, value: hidden ? "hidden" : "visible" });
  document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
}

const advance = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
    for (let step = 0; step < 5; step++) await vi.advanceTimersByTimeAsync(1);
  });

beforeEach(() => {
  hostRefresh.mockClear();
  setSession(member);
  server.use(...settingsHandlers().handlers);
});

afterEach(() => {
  setPageHidden(false);
  setSession();
  vi.restoreAllMocks();
});

it.each(["old online snapshot", "old error"])("keeps a newer explicit result after the %s arrives", async (old) => {
  const held = deferred<Response>();
  const { signals, other } = volumeReads((read) =>
    read === 1 ? held.promise : volumes(usage(39, { state: "degraded", layout: "mirror" })),
  );
  render(<Settings />);
  await waitFor(() => expect(signals).toHaveLength(1));
  refresh();
  expect(await screen.findByText("缺少硬盘", { exact: true })).toBeVisible();
  expect(meter()).toHaveAttribute("aria-valuenow", "39");
  expect(signals[0].aborted).toBe(true);
  await act(async () => {
    held.resolve(old === "old error" ? failure() : volumes(usage(10)));
    await Promise.resolve();
  });
  expect(screen.getByText("缺少硬盘", { exact: true })).toBeVisible();
  expect(meter()).toHaveAttribute("aria-valuenow", "39");
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(signals).toHaveLength(2);
  expect(other).toEqual([]);
});

it("recovers the overview with only a volume GET, and shares that result with storage", async () => {
  let reads = 0;
  server.use(http.get("/api/v1/volumes", () => (++reads === 1 ? failure() : volumes(usage(39)))));
  render(<Settings start="overview" />);
  expect(await screen.findByRole("alert")).toHaveTextContent("暂时无法读取数据卷状态");
  expect(screen.queryByText("正在读取", { exact: true })).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "刷新设备状态" }));
  expect(hostRefresh).toHaveBeenCalledTimes(1);
  expect(reads).toBe(1);
  retry();
  expect(await screen.findByRole("button", { name: /61\.0 GiB 可用/ })).toBeVisible();
  expect(hostRefresh).toHaveBeenCalledTimes(1);

  fireEvent.click(section("存储"));
  expect(meter()).toHaveAttribute("aria-valuenow", "39");
  expect(reads).toBe(2);
  expect(screen.queryByRole("button", { name: "初始化数据卷…" })).not.toBeInTheDocument();
});

it("does not treat malformed or failed reads as permission to initialize storage", async () => {
  setSession(owner);
  const { signals, other } = volumeReads((n) =>
    n === 1 ? Response.json({ items: null }) : n === 2 ? volumes() : failure(),
  );
  render(<Settings signedIn={owner} />);
  expect(await screen.findByRole("alert")).toHaveTextContent("服务返回的内容不完整");
  expect(screen.queryByText("尚未创建数据卷")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "初始化数据卷…" })).not.toBeInTheDocument();

  retry();
  expect(await screen.findByText("尚未创建数据卷")).toBeVisible();
  expect(screen.getByRole("button", { name: "初始化数据卷…" })).toBeEnabled();

  refresh();
  expect(await screen.findByText("上次读取未发现数据卷")).toBeVisible();
  expect(screen.queryByRole("button", { name: "初始化数据卷…" })).not.toBeInTheDocument();
  expect(signals).toHaveLength(3);
  expect(other.every((method) => method === "GET")).toBe(true);
});

it("marks the previous result as historical on 503 and does not resurrect it after a 403", async () => {
  const { other } = volumeReads((n) => {
    if (n === 1) return volumes(usage(39));
    if (n === 2 || n === 4) return failure();
    if (n === 3) return failure(403, "forbidden");
    return volumes(usage(51, { state: "unavailable", availableBytes: undefined }));
  });
  render(<Settings />);
  expect(await screen.findByText("在线", { exact: true })).toBeVisible();
  refresh();
  expect(await screen.findByText("上次：在线", { exact: true })).toBeVisible();
  expect(meter()).toHaveAttribute("aria-valuenow", "39");

  retry();
  expect(await screen.findByText(/没有权限执行这项操作/)).toBeVisible();
  expect(screen.queryByRole("meter", { name: "数据卷已用空间" })).not.toBeInTheDocument();
  retry();
  expect(await screen.findByText(/服务暂时不可用/)).toBeVisible();
  expect(screen.queryByText("上次：在线", { exact: true })).not.toBeInTheDocument();

  retry();
  expect(await screen.findByText("离线", { exact: true })).toBeVisible();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(hostRefresh).toHaveBeenCalledTimes(1);
  expect(other).toEqual([]);
});

it("retires an earlier read when following a new plan without changing plan writes", async () => {
  setSession(owner);
  const waiting = deferred<Response>();
  const planSlot: StoragePlanSlot = {};
  const { signals, other } = volumeReads((n) => (n === 1 ? waiting.promise : volumes(usage(39))));
  render(<Settings signedIn={owner} start="overview" planSlot={planSlot} />);
  await waitFor(() => expect(signals).toHaveLength(1));
  // The desktop's real plan store hands Settings the plan, as it would on a
  // confirmed completion. No disk or plan is changed by the fixture.
  act(() => planSlot.store?.resume(storagePlan("plan:completed", { state: "succeeded" })));
  expect(await screen.findByRole("button", { name: /61\.0 GiB 可用/ })).toBeVisible();
  expect(signals[0].aborted).toBe(true);
  await act(async () => waiting.resolve(volumes(usage(10))));
  expect(screen.getByRole("button", { name: /61\.0 GiB 可用/ })).toBeVisible();
  expect(signals).toHaveLength(2);
  expect(other.every((method) => method === "GET")).toBe(true);
});

it("discards a previous role and session even when the member ID has not changed", async () => {
  setSession(owner);
  const inFlight = deferred<Response>();
  const current = deferred<Response>();
  const { signals } = volumeReads((n) => (n === 1 ? volumes(usage(10)) : n === 2 ? inFlight.promise : current.promise));
  const view = render(<Settings signedIn={owner} />);
  expect(await screen.findByText("在线", { exact: true })).toBeVisible();
  refresh();
  await waitFor(() => expect(signals).toHaveLength(2));

  const after = session({ id: owner.user.id, role: "member" }, { csrfToken: "csrf-member" });
  setSession(after);
  view.rerender(<Settings signedIn={after} />);
  await waitFor(() => expect(signals).toHaveLength(3));
  expect(signals[1].aborted).toBe(true);
  expect(screen.queryByRole("meter", { name: "数据卷已用空间" })).not.toBeInTheDocument();

  await act(async () => current.resolve(volumes(usage(39, { state: "degraded" }))));
  expect(await screen.findByText("缺少硬盘", { exact: true })).toBeVisible();
  await act(async () => inFlight.resolve(volumes(usage(5))));
  expect(meter()).toHaveAttribute("aria-valuenow", "39");
});

it("keeps the ordinary session-ended signal for a current 401", async () => {
  const ended = vi.fn(() => setSession());
  const unsubscribe = onSessionEnded(ended);
  server.use(http.get("/api/v1/volumes", () => failure(401, "authentication_required")));
  try {
    render(<Settings />);
    await waitFor(() => expect(ended).toHaveBeenCalledTimes(1));
    expect(await screen.findByRole("alert")).toHaveTextContent("登录已失效");
    expect(screen.queryByRole("meter", { name: "数据卷已用空间" })).not.toBeInTheDocument();
  } finally {
    unsubscribe();
  }
});

it.each(["minimized", "hidden browser tab", "other settings section"] as const)(
  "shows the cached empty reading as historical when returning from %s until a fresh empty answer",
  async (path) => {
    setSession(owner);
    const waiting = deferred<Response>();
    const { signals, other } = volumeReads((n) => (n === 1 ? volumes() : waiting.promise));
    const view = render(<Settings signedIn={owner} />);
    expect(await screen.findByRole("button", { name: "初始化数据卷…" })).toBeEnabled();

    if (path === "minimized") {
      view.rerender(<Settings signedIn={owner} hidden />);
      await act(async () => undefined);
      view.rerender(<Settings signedIn={owner} />);
    } else if (path === "hidden browser tab") {
      act(() => setPageHidden(true));
      act(() => setPageHidden(false));
    } else {
      fireEvent.click(section(/我的账号/));
      fireEvent.click(section("存储"));
    }
    await waitFor(() => expect(signals).toHaveLength(2));
    expect(screen.getByText("上次读取未发现数据卷")).toBeVisible();
    expect(screen.queryByRole("button", { name: "初始化数据卷…" })).not.toBeInTheDocument();

    await act(async () => waiting.resolve(volumes()));
    expect(await screen.findByRole("button", { name: "初始化数据卷…" })).toBeEnabled();
    expect(signals).toHaveLength(2);
    expect(other.every((method) => method === "GET")).toBe(true);
  },
);

it("joins a slow conversion poll rather than canceling or overlapping it, and retires it on close", async () => {
  vi.useFakeTimers();
  const pending = deferred<Response>();
  const running = volumes(usage(37, { conversion: { state: "running", totalBytes: 10, convertedBytes: 2 } }));
  const { signals, other } = volumeReads((n) => (n === 1 ? running : pending.promise));
  const view = render(<Settings />);
  await advance(0);
  expect(meter()).toHaveAttribute("aria-valuenow", "37");
  await advance(5_000);
  expect(signals).toHaveLength(2);
  await advance(15_000);
  expect(signals).toHaveLength(2);
  expect(signals[1].aborted).toBe(false);

  view.unmount();
  expect(signals[1].aborted).toBe(true);
  await act(async () => pending.resolve(volumes(usage(90))));
  await advance(40_000);
  expect(signals).toHaveLength(2);
  expect(other).toEqual([]);
});

it("bounds a hung read and offers a GET-only retry, with no automatic burst", async () => {
  vi.useFakeTimers();
  const hung = deferred<Response>();
  const { signals, other } = volumeReads((n) => (n === 1 ? hung.promise : volumes(usage(39))));
  render(<Settings />);
  await advance(20_000);
  expect(signals).toHaveLength(1);
  expect(signals[0].aborted).toBe(false);

  await advance(10_000);
  expect(screen.getByRole("alert")).toHaveTextContent("读取数据卷超时");
  expect(signals[0].aborted).toBe(true);
  await advance(20_000);
  expect(signals).toHaveLength(1);
  retry();
  await advance(0);
  expect(meter()).toHaveAttribute("aria-valuenow", "39");
  expect(other).toEqual([]);
});
