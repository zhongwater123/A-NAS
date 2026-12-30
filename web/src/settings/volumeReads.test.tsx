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
import styles from "./settings.module.css";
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
    // Settings asks once, on opening, whether the device has 隐形斗篷 on to list it in the
    // sidebar (docs/architecture/cloak.md): no volume read, and not one a refresh repeats.
    if (input instanceof Request && new URL(input.url).pathname === "/api/v1/cloak/status") return send(input, init);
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
  vi.unstubAllGlobals();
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

/** jsdom has no container layout: report what the settings CSS renders, at
 * the 640px boundary, while keeping the actual panel, callbacks and reads. */
function settingsLayout(initialWidth: number) {
  let width = initialWidth;
  const resized = new Set<() => void>();
  const computed = getComputedStyle;
  vi.stubGlobal("getComputedStyle", (element: Element, pseudo?: string | null) => {
    const style = computed(element, pseudo);
    const compact = width <= 640;
    const pane = element.closest("[data-pane]")?.getAttribute("data-pane");
    const display = element.hasAttribute("data-settings-main")
      ? compact && pane === "sections"
        ? "none"
        : "block"
      : element.classList.contains(styles.setBack)
        ? compact
          ? "grid"
          : "none"
        : element.classList.contains(styles.setSide)
          ? compact && pane === "page"
            ? "none"
            : "flex"
          : undefined;
    if (!display) return style;
    return new Proxy(style, {
      get(target, key) {
        if (key === "display") return display;
        if (key === "getPropertyValue")
          return (name: string) => (name === "display" ? display : target.getPropertyValue(name));
        const member = Reflect.get(target, key);
        return typeof member === "function" ? member.bind(target) : member;
      },
    });
  });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private readonly measure: () => void) {}
      observe() {
        resized.add(this.measure);
      }
      disconnect() {
        resized.delete(this.measure);
      }
    },
  );
  return (next: number, deliver = true) =>
    act(() => {
      width = next;
      if (deliver) for (const notify of resized) notify();
    });
}

it("reads only the actual visible volume page at 640 and 641px, and retires its requests when minimized", async () => {
  setSession(owner);
  const resize = settingsLayout(640);
  const old = deferred<Response>();
  const { signals, other } = volumeReads((read) => {
    if (read === 1) return volumes();
    if (read === 2) return old.promise;
    return volumes(usage(read === 3 ? 39 : 45, { state: "degraded" }));
  });
  const view = render(<Settings signedIn={owner} start="account" />);
  await act(async () => undefined);
  expect(signals).toHaveLength(0);

  fireEvent.click(screen.getByRole("button", { name: "返回设置列表" }));
  fireEvent.click(section("存储"));
  expect(await screen.findByRole("button", { name: "初始化数据卷…" })).toBeEnabled();
  fireEvent.click(screen.getByRole("button", { name: "返回设置列表" }));
  resize(640);
  await act(async () => undefined);
  expect(signals).toHaveLength(1);

  // The choice to show the section list is unchanged, but wide CSS shows
  // the current storage page again. Its previous empty response is history.
  resize(641);
  await waitFor(() => expect(signals).toHaveLength(2));
  expect(screen.getByText("上次读取未发现数据卷")).toBeVisible();
  expect(screen.queryByRole("button", { name: "初始化数据卷…" })).not.toBeInTheDocument();
  resize(900);
  expect(signals).toHaveLength(2);

  view.rerender(<Settings signedIn={owner} start="account" hidden />);
  await waitFor(() => expect(signals[1].aborted).toBe(true));
  resize(880);
  expect(signals).toHaveLength(2);
  view.rerender(<Settings signedIn={owner} start="account" />);
  expect(await screen.findByText("缺少硬盘", { exact: true })).toBeVisible();
  expect(meter()).toHaveAttribute("aria-valuenow", "39");
  await act(async () => old.resolve(volumes(usage(10))));
  expect(meter()).toHaveAttribute("aria-valuenow", "39");
  expect(signals).toHaveLength(3);

  refresh();
  await waitFor(() => expect(meter()).toHaveAttribute("aria-valuenow", "45"));
  expect(signals).toHaveLength(4);
  fireEvent.click(section("我的账号"));
  await act(async () => undefined);
  expect(signals).toHaveLength(4);
  expect(other.every((method) => method === "GET")).toBe(true);
});

it("does not resume while a restored narrow window still displays only the section list", async () => {
  const resize = settingsLayout(640);
  const obsolete = deferred<Response>();
  const { signals } = volumeReads((read) => (read === 2 ? obsolete.promise : volumes(usage(read === 1 ? 15 : 39))));
  const view = render(<Settings />);
  expect(await screen.findByText("在线", { exact: true })).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "返回设置列表" }));
  resize(641);
  await waitFor(() => expect(signals).toHaveLength(2));

  view.rerender(<Settings hidden />);
  await waitFor(() => expect(signals[1].aborted).toBe(true));
  // No resize callback happens while this minimized page has no layout.
  resize(640, false);
  view.rerender(<Settings />);
  await act(async () => undefined);
  expect(signals).toHaveLength(2);

  fireEvent.click(section("存储"));
  await waitFor(() => expect(meter()).toHaveAttribute("aria-valuenow", "39"));
  await act(async () => obsolete.resolve(volumes(usage(5))));
  expect(meter()).toHaveAttribute("aria-valuenow", "39");
  expect(signals).toHaveLength(3);
});

it.each([
  ["conversion", { conversion: { state: "running" } }],
  ["spread", { spread: { state: "waiting", unusableBytes: "unknown" } }],
  ["missing disk", { missingDisks: [{ model: "Fixture disk" }] }],
  ["empty actionable identity", { id: "" }],
  ["unknown list field", undefined],
] as const)("rejects an invalid %s in a successful read instead of trusting it", async (_name, invalid) => {
  const { signals, other } = volumeReads((read) => {
    if (read === 1) return volumes(usage(39));
    if (read === 2) {
      if (!invalid) return Response.json({ items: [], partial: true });
      return Response.json({ items: [{ ...usage(10), ...invalid }] });
    }
    return volumes(usage(45, { conversion: { state: "waiting", totalBytes: 80, convertedBytes: 2 } }));
  });
  render(<Settings />);
  expect(await screen.findByText("在线", { exact: true })).toBeVisible();

  refresh();
  expect(await screen.findByRole("alert")).toHaveTextContent("服务返回的内容不完整");
  expect(screen.getByText("上次：在线", { exact: true })).toBeVisible();
  expect(meter()).toHaveAttribute("aria-valuenow", "39");

  retry();
  await waitFor(() => expect(meter()).toHaveAttribute("aria-valuenow", "45"));
  expect(signals).toHaveLength(3);
  expect(other).toEqual([]);
});

it("does not accept a structurally valid list at the wrong success status", async () => {
  const { signals } = volumeReads((read) =>
    read === 1 ? Response.json({ items: [] }, { status: 201 }) : volumes(usage(39)),
  );
  render(<Settings />);
  expect(await screen.findByRole("alert")).toHaveTextContent("服务返回的内容不完整");
  expect(screen.queryByText("尚未创建数据卷")).not.toBeInTheDocument();
  retry();
  await waitFor(() => expect(meter()).toHaveAttribute("aria-valuenow", "39"));
  expect(signals).toHaveLength(2);
});
