import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import type { Notification } from "../api.generated";
import { deferred } from "../test/deferred";
import { session } from "../test/fixtures";
import { apiError, http, server } from "../test/server";
import { NotificationCenter } from "./NotificationCenter";

const notice = (id: string): Notification => ({
  id: `notification:${id}`,
  kind: "credential_reset",
  actorUsername: `测试${id}`,
  createdAt: "2026-10-07T10:00:00Z",
});
const a = notice("甲");
const b = notice("乙");
const c = notice("丙");
const alert = () => screen.findByRole("alertdialog", { name: "账号通知" });
const button = (name: string) => screen.getByRole("button", { name });

beforeEach(() => setSession(session()));
afterEach(() => {
  setSession();
  vi.restoreAllMocks();
});

it("confirms only the items with a 204 and explicitly rechecks before retrying the remaining ones", async () => {
  const failFirst = deferred();
  const send = vi.spyOn(globalThis, "fetch");
  const sent: string[] = [];
  let gets = 0;
  server.use(
    http.get("/api/v1/notifications", ({ response }) => {
      // Even an overlapping readback cannot revive a confirmed item or
      // add another notification to the retry selected by this user.
      return response(200).json({ items: ++gets === 1 ? [a, b] : [a, b, c] });
    }),
    http.post("/api/v1/notifications/{notificationId}/acknowledge", async ({ params, response }) => {
      sent.push(params.notificationId);
      if (params.notificationId === b.id && sent.filter((id) => id === b.id).length === 1) {
        await failFirst.promise;
        return response.untyped(HttpResponse.json(apiError("try_later"), { status: 503 }));
      }
      return response(204).empty();
    }),
  );
  render(<NotificationCenter />);
  try {
    await alert();
    const confirm = button("知道了");
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await waitFor(() => expect(sent.toSorted()).toEqual([a.id, b.id].toSorted()));
    await waitFor(() => expect(screen.queryByText(/测试甲/)).toBeNull());
    expect(screen.getByText(/测试乙/)).toBeVisible();

    failFirst.resolve();
    const check = await screen.findByRole("button", { name: "检查通知" });
    expect(gets).toBe(1);
    expect(screen.getByText(/测试乙/)).toBeVisible();
    expect(screen.queryByRole("button", { name: "确认剩余通知" })).toBeNull();

    fireEvent.click(check);
    fireEvent.click(check);
    const retry = await screen.findByRole("button", { name: "确认剩余通知" });
    expect(sent.toSorted()).toEqual([a.id, b.id].toSorted());
    expect(gets).toBe(2);
    expect(screen.queryByText(/测试甲|测试丙/)).toBeNull();
    fireEvent.click(retry);
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(sent.slice(0, 2).toSorted()).toEqual([a.id, b.id].toSorted());
    expect(sent.slice(2)).toEqual([b.id]);
    expect(gets).toBe(2);
    // MSW reconstructs a Request without its cache mode; inspect the
    // actual request handed to fetch, before that reconstruction.
    const readModes = send.mock.calls.flatMap(([input]) =>
      input instanceof Request && input.method === "GET" ? [input.cache] : [],
    );
    expect(readModes).toEqual(["no-store", "no-store"]);
  } finally {
    failFirst.resolve();
  }
});

it("does not treat another successful status as an acknowledgement or a partial list as authoritative", async () => {
  const sent: string[] = [];
  let gets = 0;
  server.use(
    http.get("/api/v1/notifications", ({ response }) => {
      if (++gets === 1) return response(200).json({ items: [a] });
      if (gets === 2) {
        return response.untyped(
          HttpResponse.json({ items: [] }, { status: 206, headers: { "Content-Range": "items 1-1/2" } }),
        );
      }
      return response.untyped(HttpResponse.json({ items: null }));
    }),
    http.post("/api/v1/notifications/{notificationId}/acknowledge", ({ params, response }) => {
      sent.push(params.notificationId);
      return response.untyped(HttpResponse.json({ ok: true }));
    }),
  );
  render(<NotificationCenter />);
  await alert();
  fireEvent.click(button("知道了"));
  await screen.findByRole("button", { name: "检查通知" });

  for (let read = 2; read <= 3; read++) {
    fireEvent.click(button("检查通知"));
    expect(await screen.findByText(/未能读取最新状态/)).toBeVisible();
    expect(screen.getByText(/测试甲/)).toBeVisible();
    expect(screen.queryByRole("button", { name: "确认剩余通知" })).toBeNull();
    expect(gets).toBe(read);
  }
  expect(sent).toEqual([a.id]);
});

it("does not mistake a 404 for success, but drops a notice absent from the complete readback", async () => {
  const sent: string[] = [];
  let gets = 0;
  server.use(
    http.get("/api/v1/notifications", ({ response }) => response(200).json({ items: ++gets === 1 ? [a] : [] })),
    http.post("/api/v1/notifications/{notificationId}/acknowledge", ({ params, response }) => {
      sent.push(params.notificationId);
      return response(404).json(apiError("not_found"));
    }),
  );
  render(<NotificationCenter />);
  await alert();
  fireEvent.click(button("知道了"));
  fireEvent.click(await screen.findByRole("button", { name: "检查通知" }));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(screen.queryByText(/已确认/)).toBeNull();
  expect(sent).toEqual([a.id]);
  expect(gets).toBe(2);
});

it.each([false, true])("allows local defer during an unknown confirmation (deadline: %s)", async (deadline) => {
  if (deadline) vi.useFakeTimers({ shouldAdvanceTime: true });
  const initial = deferred();
  const held = deferred();
  let pending: AbortSignal | undefined;
  let posts = 0;
  let gets = 0;
  server.use(
    http.get("/api/v1/notifications", async ({ response }) => {
      gets++;
      await initial.promise;
      return response(200).json({ items: [a] });
    }),
    http.post("/api/v1/notifications/{notificationId}/acknowledge", async ({ request, response }) => {
      posts++;
      pending = request.signal;
      await held.promise;
      return response(204).empty();
    }),
  );
  render(
    <>
      <button type="button">桌面操作</button>
      <NotificationCenter />
    </>,
  );
  const desktop = button("桌面操作");
  try {
    desktop.focus();
    initial.resolve();
    const modal = await alert();
    await waitFor(() => expect(modal).toHaveFocus());
    expect(within(modal).queryByRole("button", { name: "稍后处理" })).toBeNull();
    fireEvent.click(button("知道了"));
    await waitFor(() => expect(pending).toBeDefined());

    if (deadline) {
      await act(async () => vi.advanceTimersByTimeAsync(30_000));
      await screen.findByRole("button", { name: "检查通知" });
      expect(pending?.aborted).toBe(true);
      expect(screen.getByText(/未能核实/)).toBeVisible();
    }
    expect(screen.getByText(/刷新页面或重新登录时，仍待确认的通知会再显示/)).toBeVisible();
    fireEvent.click(button("稍后处理"));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(desktop).toHaveFocus();
    expect(pending?.aborted).toBe(true);
    await act(async () => held.resolve());
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(posts).toBe(1);
    expect(gets).toBe(1);
  } finally {
    initial.resolve();
    held.resolve();
  }
});

it("ignores a held old-account verification when another account gets its own desktop", async () => {
  const held = deferred();
  let checking: AbortSignal | undefined;
  let gets = 0;
  const sent: Array<[string, string | null]> = [];
  server.use(
    http.get("/api/v1/notifications", async ({ request, response }) => {
      const index = ++gets;
      if (index === 2) {
        checking = request.signal;
        await held.promise;
        return response(200).json({ items: [] });
      }
      return response(200).json({ items: index === 1 ? [a] : [c] });
    }),
    http.post("/api/v1/notifications/{notificationId}/acknowledge", ({ request, params, response }) => {
      sent.push([params.notificationId, request.headers.get("X-CSRF-Token")]);
      return params.notificationId === a.id ? response(404).json(apiError("not_found")) : response(204).empty();
    }),
  );
  const { rerender } = render(<NotificationCenter key="one" />);
  try {
    await alert();
    fireEvent.click(button("知道了"));
    fireEvent.click(await screen.findByRole("button", { name: "检查通知" }));
    await waitFor(() => expect(checking).toBeDefined());

    setSession(session({ id: "user:fixture-two", username: "fixture-two" }, { csrfToken: "fixture-two-token" }));
    rerender(<NotificationCenter key="two" />);
    expect(await screen.findByText(/测试丙/)).toBeVisible();
    expect(checking?.aborted).toBe(true);
    await act(async () => held.resolve());
    expect(screen.getByText(/测试丙/)).toBeVisible();
    expect(screen.queryByText(/测试甲/)).toBeNull();
    expect(button("知道了")).toBeVisible();
    fireEvent.click(button("知道了"));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(sent).toEqual([
      [a.id, "csrf-test"],
      [c.id, "fixture-two-token"],
    ]);
    expect(gets).toBe(3);
  } finally {
    held.resolve();
  }
});

it("keeps desktop focus inside a mandatory account notice until an explicit action", async () => {
  const initial = deferred();
  let posts = 0;
  server.use(
    http.get("/api/v1/notifications", async ({ response }) => {
      await initial.promise;
      return response(200).json({ items: [a] });
    }),
    http.post("/api/v1/notifications/{notificationId}/acknowledge", ({ response }) => {
      posts++;
      return response(204).empty();
    }),
  );
  const user = userEvent.setup();
  render(
    <>
      <button type="button">桌面操作</button>
      <NotificationCenter />
    </>,
  );
  const outside = button("桌面操作");
  outside.focus();
  initial.resolve();
  const modal = await alert();
  await waitFor(() => expect(modal).toHaveFocus());
  await user.tab();
  const confirm = within(modal).getByRole("button", { name: "知道了" });
  expect(confirm).toHaveFocus();
  await user.tab();
  expect(confirm).toHaveFocus();
  await user.tab({ shift: true });
  expect(confirm).toHaveFocus();
  await user.keyboard("{Escape}");
  expect(modal).toBeVisible();
  fireEvent.pointerDown(outside);
  expect(modal).toBeVisible();
  expect(outside).not.toHaveFocus();
  expect(posts).toBe(0);
  await user.click(confirm);
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  await waitFor(() => expect(outside).toHaveFocus());
  expect(posts).toBe(1);
});
