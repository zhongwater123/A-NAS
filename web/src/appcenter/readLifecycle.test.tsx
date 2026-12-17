import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import { deferred } from "../test/deferred";
import { session } from "../test/fixtures";
import { app, appsHandlers, job, memosPlan } from "../test/handlers/apps";
import { http, server } from "../test/server";
import { AppCenterPanel } from "./AppCenterPanel";
import * as appAPI from "./api";

beforeEach(() => setSession(session()));
afterEach(() => setSession());

const installed = () => app("memos", { state: "installed", total: 1, running: 1 });
const installing = () => app("memos", { state: "installing", job: job({ startedAt: "2026-01-01T00:00:00Z" }) });

async function openPlan() {
  fireEvent.click(await screen.findByRole("button", { name: /^安装(?: Memos)?$/ }));
  return within(screen.getByRole("dialog", { name: "安装计划" }));
}

it("opens one plan when React replays the sheet effect under StrictMode", async () => {
  const readPlan = vi.spyOn(appAPI, "readPlan");
  server.use(...appsHandlers(() => [app("memos")]));
  try {
    render(
      <StrictMode>
        <AppCenterPanel />
      </StrictMode>,
    );
    const dialog = await openPlan();
    expect(await dialog.findByText(/确认后 A-NAS 将执行/)).toBeTruthy();
    expect(readPlan).toHaveBeenCalledOnce();
  } finally {
    readPlan.mockRestore();
  }
});

it("retires a plan on dismissal and on closing the window without carrying a late response into another opening", async () => {
  const first = deferred();
  const second = deferred();
  const reads: AbortSignal[] = [];
  server.use(...appsHandlers(() => [app("memos")]));
  server.use(
    http.get("/api/v1/apps/{appId}/plan", async ({ request, response }) => {
      reads.push(request.signal);
      const old = reads.length === 1;
      await (old ? first.promise : second.promise);
      return response(200).json({ ...memosPlan, version: old ? "旧计划" : "新计划" });
    }),
  );
  const { unmount } = render(<AppCenterPanel />);
  try {
    await openPlan();
    await waitFor(() => expect(reads).toHaveLength(1));
    fireEvent.keyDown(screen.getByRole("dialog", { name: "安装计划" }), { key: "Escape" });
    expect(reads[0].aborted).toBe(true);
    expect(screen.queryByRole("dialog", { name: "安装计划" })).toBeNull();

    const reopened = await openPlan();
    await waitFor(() => expect(reads).toHaveLength(2));
    await act(async () => first.resolve());
    expect(reopened.queryByText(/旧计划/)).toBeNull();
    expect(reopened.getByRole("button", { name: "确认安装" })).toBeDisabled();
    expect(reads[1].aborted).toBe(false);
    unmount();
    expect(reads[1].aborted).toBe(true);
  } finally {
    first.resolve();
    second.resolve();
  }
});

it.each(["slow answer", "timeout"])(
  "uses a separate plan budget for %s and never submits or repeats a timed-out plan",
  async (outcome) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const first = deferred();
    const next = deferred();
    const reads: AbortSignal[] = [];
    const writes: string[] = [];
    server.use(...appsHandlers(() => [app("memos")]));
    server.use(
      http.get("/api/v1/apps/{appId}/plan", async ({ request, response }) => {
        reads.push(request.signal);
        const initial = reads.length === 1;
        await (initial ? first.promise : next.promise);
        return response(200).json({ ...memosPlan, version: initial ? "首个计划" : "重试计划" });
      }),
      http.post("/api/v1/apps/{appId}/install", ({ request, response }) => {
        writes.push(request.url);
        return response(202).json(job());
      }),
    );
    const { unmount } = render(<AppCenterPanel />);
    try {
      const dialog = await openPlan();
      await waitFor(() => expect(reads).toHaveLength(1));
      await act(async () => vi.advanceTimersByTimeAsync(35_000));
      expect(reads[0].aborted).toBe(false);
      expect(dialog.getByRole("button", { name: "确认安装" })).toBeDisabled();

      if (outcome === "slow answer") {
        first.resolve();
        expect(await dialog.findByText(/首个计划/)).toBeTruthy();
        await act(async () => vi.advanceTimersByTimeAsync(26_000));
        expect(reads[0].aborted).toBe(false);
        expect(reads).toHaveLength(1);
      } else {
        await act(async () => vi.advanceTimersByTimeAsync(25_000));
        expect(reads[0].aborted).toBe(true);
        expect(await dialog.findByRole("alert")).toHaveTextContent("读取安装计划超时，未提交安装");
        expect(dialog.queryByRole("button", { name: "确认安装" })).toBeNull();
        await act(async () => vi.advanceTimersByTimeAsync(10_000));
        expect(reads).toHaveLength(1);
        fireEvent.click(dialog.getByRole("button", { name: "重新生成计划" }));
        await waitFor(() => expect(reads).toHaveLength(2));
        await act(async () => first.resolve());
        expect(dialog.queryByText(/首个计划/)).toBeNull();
        next.resolve();
        expect(await dialog.findByText(/重试计划/)).toBeTruthy();
      }
      expect(dialog.getByRole("button", { name: "确认安装" })).toBeEnabled();
      expect(writes).toEqual([]);
    } finally {
      first.resolve();
      next.resolve();
      unmount();
      vi.useRealTimers();
    }
  },
);

it.each(["idle", "busy"])(
  "pauses %s polling in a minimized desktop window and refreshes once on restore",
  async (mode) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let reads = 0;
    let state = mode === "idle" ? app("memos") : installing();
    server.use(
      http.get("/api/v1/apps", ({ response }) => {
        reads++;
        return response(200).json({ dataSource: "simulated", apps: [state] });
      }),
    );
    const { container, unmount } = render(
      <div data-window-id="apps">
        <AppCenterPanel />
      </div>,
    );
    const frame = container.firstElementChild as HTMLElement;
    try {
      if (mode === "idle") await screen.findByRole("button", { name: "Memos，可安装" });
      else await screen.findByLabelText("有任务进行中");
      await act(async () => {
        frame.hidden = true;
      });
      await act(async () => vi.advanceTimersByTimeAsync(30_000));
      expect(reads).toBe(1);
      state = installed();
      await act(async () => {
        frame.hidden = false;
      });
      expect(await screen.findByRole("button", { name: "Memos，已安装" })).toBeTruthy();
      expect(reads).toBe(2);
    } finally {
      unmount();
      vi.useRealTimers();
    }
  },
);

it("waits for both the desktop frame and the browser tab to become visible before reading the list", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  let visible = false;
  const visibility = vi
    .spyOn(document, "visibilityState", "get")
    .mockImplementation(() => (visible ? "visible" : "hidden"));
  const held = deferred();
  let calls = 0;
  server.use(
    http.get("/api/v1/apps", async ({ response }) => {
      calls++;
      await held.promise;
      return response(200).json({ dataSource: "simulated", apps: [app("memos")] });
    }),
  );
  const { container, unmount } = render(
    <div data-window-id="apps" hidden>
      <AppCenterPanel />
    </div>,
  );
  try {
    await act(async () => vi.advanceTimersByTimeAsync(12_000));
    expect(calls).toBe(0);
    await act(async () => {
      visible = true;
      document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
    });
    await act(async () => vi.advanceTimersByTimeAsync(12_000));
    expect(calls).toBe(0);
    await act(async () => {
      visible = false;
      document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
      (container.firstElementChild as HTMLElement).hidden = false;
    });
    await act(async () => vi.advanceTimersByTimeAsync(12_000));
    expect(calls).toBe(0);
    await act(async () => {
      visible = true;
      document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
    });
    await waitFor(() => expect(calls).toBe(1));
    held.resolve();
    expect(await screen.findByRole("button", { name: "Memos，可安装" })).toBeTruthy();
    expect(calls).toBe(1);
  } finally {
    held.resolve();
    unmount();
    visibility.mockRestore();
    vi.useRealTimers();
  }
});

it("lets an already active list read finish across desktop minimize and restore", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const hold = deferred();
  const reads: AbortSignal[] = [];
  server.use(
    http.get("/api/v1/apps", async ({ request, response }) => {
      reads.push(request.signal);
      if (reads.length === 1) return response(200).json({ dataSource: "simulated", apps: [installing()] });
      await hold.promise;
      return response(200).json({ dataSource: "simulated", apps: [installed()] });
    }),
  );
  const { container, unmount } = render(
    <div data-window-id="apps">
      <AppCenterPanel />
    </div>,
  );
  const frame = container.firstElementChild as HTMLElement;
  try {
    await screen.findByLabelText("有任务进行中");
    await act(async () => vi.advanceTimersByTimeAsync(1_500));
    await waitFor(() => expect(reads).toHaveLength(2));
    await act(async () => {
      frame.hidden = true;
    });
    await act(async () => vi.advanceTimersByTimeAsync(4_500));
    await act(async () => {
      frame.hidden = false;
    });
    await act(async () => vi.advanceTimersByTimeAsync(3_000));
    expect(reads).toHaveLength(2);
    expect(reads[1].aborted).toBe(false);
    hold.resolve();
    expect(await screen.findByRole("button", { name: "Memos，已安装" })).toBeTruthy();
    expect(reads).toHaveLength(2);
  } finally {
    hold.resolve();
    unmount();
    vi.useRealTimers();
  }
});
