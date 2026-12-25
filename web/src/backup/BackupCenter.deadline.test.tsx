import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";

import { schedule } from "../test/handlers/backup";
import { filesHandlers, ownSpace } from "../test/handlers/files";
import { apiError, http, server } from "../test/server";
import * as api from "./api";
import { BackupCenter } from "./BackupCenter";

const first: api.Snapshot = {
  id: "snapshot:deadline-first",
  name: "先前验证的快照",
  spaceId: ownSpace.id,
  origin: "scheduled",
  createdBy: "system",
  createdAt: "2026-10-12T03:00:00Z",
  fileCount: 2,
  sizeBytes: 1024,
};
const second = { ...first, id: "snapshot:deadline-second", name: "第二轮读到的快照" };
const latest = { ...first, id: "snapshot:deadline-latest", name: "恢复后读到的快照" };
const spaceRetry = "重试读取个人空间的保护状态";

function serveReads(failSecondSnapshot = false) {
  const counts = { snapshots: 0, schedule: 0, entries: 0 };
  server.use(
    ...filesHandlers({ spaces: [ownSpace] }),
    http.get("/api/v1/spaces/{spaceId}/snapshots", ({ response }) => {
      counts.snapshots++;
      if (counts.snapshots === 2 && failSecondSnapshot) {
        return response.untyped(Response.json(apiError("request_failed"), { status: 503 }));
      }
      return response(200).json({ items: [counts.snapshots === 1 ? first : counts.snapshots === 2 ? second : latest] });
    }),
    http.get("/api/v1/spaces/{spaceId}/snapshot-schedule", ({ response }) => {
      counts.schedule++;
      return response(200).json(
        schedule(ownSpace, {
          enabled: counts.schedule !== 2,
          time: counts.schedule === 1 ? "03:00" : counts.schedule === 2 ? "04:00" : "06:00",
        }),
      );
    }),
    http.get("/api/v1/snapshots/{snapshotId}/entries", ({ response }) => {
      counts.entries++;
      return response(200).json({ items: [] });
    }),
  );
  return counts;
}

function openBackup() {
  const view = render(
    <div data-window-id="backup">
      <BackupCenter userId="user:owner" isAdmin />
    </div>,
  );
  return {
    frame: view.container.firstElementChild!,
    go: (name: string) =>
      fireEvent.click(within(screen.getByRole("navigation", { name: "备份中心导航" })).getByRole("button", { name })),
  };
}

const overview = () => within(screen.getByRole("region", { name: "个人空间" }));
const protection = () => within(screen.getByRole("region", { name: "保护状态" }));
const timeline = () => within(screen.getByRole("listbox", { name: "快照列表" }));
const scheduleSwitch = async () =>
  within(await screen.findByRole("region", { name: "个人空间的定时快照" })).getByRole("switch");

// Control only the real 30 s client deadline, not MSW or React's own timers.
function deadlines() {
  let now = 0;
  let next = 0;
  const pending = new Map<number, { at: number; run: () => void }>();
  const browserTimers: Pick<Window, "setTimeout" | "clearTimeout"> = window;
  const set = browserTimers.setTimeout.bind(browserTimers);
  const clear = browserTimers.clearTimeout.bind(browserTimers);
  const clock = vi.spyOn(browserTimers, "setTimeout").mockImplementation((task, delay, ...args) => {
    if (delay !== 30_000 || typeof task !== "function") return set(task, delay, ...args);
    const id = --next;
    pending.set(id, { at: now + delay, run: () => task(...args) });
    return id;
  });
  const cleanup = vi.spyOn(browserTimers, "clearTimeout").mockImplementation((id) => {
    if (typeof id === "number" && id < 0) pending.delete(id);
    else clear(id);
  });
  return {
    get remaining() {
      return pending.size;
    },
    advance: (ms: number) =>
      act(async () => {
        now += ms;
        for (const [id, timer] of pending) {
          if (timer.at > now) continue;
          pending.delete(id);
          timer.run();
        }
      }),
    restore: () => {
      clock.mockRestore();
      cleanup.mockRestore();
    },
  };
}

// The second typed GET succeeds at the transport, but its caller stays
// pending after decoding. Even aborting the supplied signal won't settle it.
function holdSecond<T>(actual: (id: string, signal?: AbortSignal) => Promise<T>) {
  let resume = () => {};
  const blocked = new Promise<void>((resolve) => {
    resume = resolve;
  });
  let count = 0;
  let heldSignal: AbortSignal | undefined;
  let pending: Promise<T> | undefined;
  return {
    get signal() {
      return heldSignal;
    },
    read: (id: string, signal?: AbortSignal) => {
      const response = actual(id, signal);
      if (++count !== 2) return response;
      pending = response.then(async (value) => {
        heldSignal = signal;
        await blocked;
        return value;
      });
      return pending;
    },
    release: () => resume(),
    finish: async () => {
      resume();
      await pending;
    },
  };
}

it.each(["schedule", "snapshots"] as const)(
  "bounds a stalled %s poll without mixing the overview pair or letting a late reply apply",
  async (endpoint) => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const clock = deadlines();
    const counts = serveReads();
    const plan = holdSecond(api.getSchedule);
    const snapshots = holdSecond(api.listSnapshots);
    const delayed = endpoint === "schedule" ? plan : snapshots;
    const spy =
      endpoint === "schedule"
        ? vi.spyOn(api, "getSchedule").mockImplementation(plan.read)
        : vi.spyOn(api, "listSnapshots").mockImplementation(snapshots.read);

    try {
      const { go } = openBackup();
      await within(await screen.findByRole("region", { name: "个人空间" })).findByText("定时 · 每天 03:00");
      go("快照");
      expect(await timeline().findByText(first.name)).toBeVisible();
      expect(await screen.findByRole("button", { name: "全部恢复" })).toBeVisible();
      await act(async () => vi.advanceTimersByTime(60_000));
      await expect.poll(() => delayed.signal).toBeDefined();

      if (endpoint === "schedule") expect(await timeline().findByText(second.name)).toBeVisible();
      else {
        go("定时快照");
        expect(await scheduleSwitch()).toHaveAttribute("aria-checked", "false");
      }
      go("概览");
      expect(overview().getByText("定时 · 每天 03:00")).toBeVisible();
      await clock.advance(29_999);
      expect(delayed.signal?.aborted).toBe(false);
      expect(protection().queryByText("无法确认保护状态")).toBeNull();

      await clock.advance(1);
      expect(delayed.signal?.aborted).toBe(true);
      expect(await protection().findByText("无法确认保护状态")).toBeVisible();
      expect(clock.remaining).toBe(0);
      expect([counts.snapshots, counts.schedule]).toEqual([2, 2]);

      if (endpoint === "schedule") {
        go("定时快照");
        expect(await screen.findByText(/读取超时.*仍显示上次读取的设置/)).toBeVisible();
        expect(await scheduleSwitch()).toHaveAttribute("aria-checked", "true");
        fireEvent.click(screen.getByRole("button", { name: spaceRetry }));
      } else {
        const entries = counts.entries;
        go("快照");
        expect(await screen.findByText(/读取超时.*仍显示上次读取的快照列表/)).toBeVisible();
        expect(timeline().getByRole("option", { name: new RegExp(first.name) })).toBeDisabled();
        expect(screen.queryByRole("region", { name: "快照 " + first.name })).toBeNull();
        expect(screen.queryByRole("button", { name: "全部恢复" })).toBeNull();
        expect(screen.queryByRole("button", { name: "长期保留" })).toBeNull();
        expect(screen.queryByRole("button", { name: "删除" })).toBeNull();
        expect(counts.entries).toBe(entries);
        await act(async () => vi.advanceTimersByTime(59_999));
        expect([counts.snapshots, counts.schedule]).toEqual([2, 2]);
        await act(async () => vi.advanceTimersByTime(1));
      }

      go("概览");
      expect(await overview().findByText("定时 · 每天 06:00")).toBeVisible();
      await act(async () => delayed.finish());
      expect(overview().getByText("定时 · 每天 06:00")).toBeVisible();
      expect(overview().queryByText(/读取超时/)).toBeNull();
      expect([counts.snapshots, counts.schedule]).toEqual([3, 3]);
      go("快照");
      expect(await timeline().findByText(latest.name)).toBeVisible();
      expect(timeline().queryByText(second.name)).toBeNull();
    } finally {
      delayed.release();
      spy.mockRestore();
      clock.restore();
      vi.useRealTimers();
    }
  },
);

it("retires both child deadlines when the backup window is minimized, not as a read failure", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  const clock = deadlines();
  const counts = serveReads();
  const plan = holdSecond(api.getSchedule);
  const snapshots = holdSecond(api.listSnapshots);
  const scheduleSpy = vi.spyOn(api, "getSchedule").mockImplementation(plan.read);
  const snapshotsSpy = vi.spyOn(api, "listSnapshots").mockImplementation(snapshots.read);
  try {
    const { frame } = openBackup();
    await within(await screen.findByRole("region", { name: "个人空间" })).findByText("定时 · 每天 03:00");
    await act(async () => vi.advanceTimersByTime(60_000));
    await expect.poll(() => [!!plan.signal, !!snapshots.signal]).toEqual([true, true]);
    await act(async () => frame.setAttribute("hidden", ""));
    await expect.poll(() => [plan.signal?.aborted, snapshots.signal?.aborted]).toEqual([true, true]);
    expect(clock.remaining).toBe(0);
    await clock.advance(90_000);
    await act(async () => vi.advanceTimersByTime(180_000));
    expect([counts.snapshots, counts.schedule]).toEqual([2, 2]);
    expect(frame.textContent).not.toContain("读取超时");

    await act(async () => frame.removeAttribute("hidden"));
    expect(await overview().findByText("定时 · 每天 06:00")).toBeVisible();
    await act(async () => {
      await Promise.all([plan.finish(), snapshots.finish()]);
    });
    expect(protection().queryByText("无法确认保护状态")).toBeNull();
    expect(overview().getByText("定时 · 每天 06:00")).toBeVisible();
    expect([counts.snapshots, counts.schedule]).toEqual([3, 3]);
  } finally {
    plan.release();
    snapshots.release();
    scheduleSpy.mockRestore();
    snapshotsSpy.mockRestore();
    clock.restore();
    vi.useRealTimers();
  }
});

it("does not turn an older timed-out manual read into a failure over a newer successful pair", async () => {
  const clock = deadlines();
  const counts = serveReads();
  const plan = holdSecond(api.getSchedule);
  const spy = vi.spyOn(api, "getSchedule").mockImplementation(plan.read);
  try {
    const { go } = openBackup();
    await within(await screen.findByRole("region", { name: "个人空间" })).findByText("定时 · 每天 03:00");
    go("快照");
    fireEvent.click(screen.getByRole("button", { name: "刷新快照" }));
    await expect.poll(() => plan.signal).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "刷新快照" }));
    go("概览");
    expect(await overview().findByText("定时 · 每天 06:00")).toBeVisible();
    await clock.advance(30_000);
    expect(plan.signal?.aborted).toBe(true);
    expect(clock.remaining).toBe(0);
    await act(async () => plan.finish());
    expect(overview().getByText("定时 · 每天 06:00")).toBeVisible();
    expect(protection().queryByText("无法确认保护状态")).toBeNull();
    expect([counts.snapshots, counts.schedule]).toEqual([3, 3]);
  } finally {
    plan.release();
    spy.mockRestore();
    clock.restore();
  }
});

it("keeps the previously established error view for a settled snapshot 503", async () => {
  const counts = serveReads(true);
  const clock = deadlines();
  try {
    const { go } = openBackup();
    await within(await screen.findByRole("region", { name: "个人空间" })).findByText("定时 · 每天 03:00");
    go("快照");
    expect(await timeline().findByText(first.name)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "刷新快照" }));
    await expect.poll(() => counts.snapshots).toBe(2);
    go("概览");
    expect(await protection().findByText("无法确认保护状态")).toBeVisible();
    go("快照");
    expect(screen.queryByRole("listbox", { name: "快照列表" })).toBeNull();
    expect(screen.queryByText(/读取超时|仍显示上次读取的快照列表/)).toBeNull();
    expect(clock.remaining).toBe(0);
  } finally {
    clock.restore();
  }
});

it("lets the create dialog go when checking the list gets no answer", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  serveReads();
  let created = false;
  server.use(
    http.post("/api/v1/spaces/{spaceId}/snapshots", ({ response }) => {
      created = true;
      return response.untyped(Response.json(apiError("insufficient_storage"), { status: 507 }));
    }),
    http.get("/api/v1/spaces/{spaceId}/snapshots", () => (created ? new Promise<never>(() => {}) : undefined)),
  );
  try {
    const { go } = openBackup();
    await screen.findByRole("navigation", { name: "备份中心导航" });
    go("快照");
    const open = await screen.findByRole("button", { name: "创建快照" });
    await vi.waitFor(() => expect(open).toBeEnabled());
    fireEvent.click(open);
    const dialog = within(await screen.findByRole("dialog", { name: "创建快照" }));
    fireEvent.click(dialog.getByRole("button", { name: "创建快照" }));
    expect(await dialog.findByText(/创建结果未确认。数据卷剩余空间不足。/)).toBeVisible();
    fireEvent.click(dialog.getByRole("button", { name: "核对快照" }));
    expect(dialog.getByRole("button", { name: "稍后核对" })).toBeDisabled();
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(dialog.getByText("未能读取快照列表，请稍后再核对。")).toBeVisible();
    expect(dialog.getByRole("button", { name: "稍后核对" })).toBeEnabled();
  } finally {
    vi.useRealTimers();
  }
});
