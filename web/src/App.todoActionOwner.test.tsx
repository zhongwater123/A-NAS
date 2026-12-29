import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, expect, it } from "vitest";

import App from "./App";
import { deferred } from "./test/deferred";
import { serveDesktop } from "./test/handlers/shell";
import { todo, todosHandlers } from "./test/handlers/todos";
import { apiError, http, server } from "./test/server";
import type { Todo } from "./todos/api";
import { forgetTodos } from "./todos/queries";

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.releasePointerCapture ??= () => undefined;
  Element.prototype.scrollIntoView ??= () => undefined;
});
afterEach(() => {
  forgetTodos();
  localStorage.clear();
});
const a = todo({ id: "one", title: "交水费" });
const b = todo({ id: "two", title: "交电费" });
const closed = (item: Todo, status: "done" | "ignored"): Todo => ({
  ...item,
  status,
  closedAt: "2026-10-12T10:00:00Z",
  closedById: "user:owner",
  closedByName: "owner",
  snoozedUntil: undefined,
});

async function open() {
  serveDesktop();
  server.use(...todosHandlers({ todos: [a, b] }).handlers);
  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole("button", { name: "打开待办" }));
  const panel = within(await screen.findByRole("dialog", { name: "待办" }));
  await panel.findByRole("button", { name: "已处理：交水费" });
  return { user, panel };
}

it.each(["repeat", "ignore", "snooze", "edit"] as const)(
  "keeps the same row owned while a held action settles: %s",
  async (attempt) => {
    let items = [a, b];
    const sent: Array<{ id: string; action: string }> = [];
    const { promise: held, resolve: release } = deferred();
    const { user, panel } = await open();
    server.use(
      http.get("/api/v1/todos", ({ response }) => response(200).json({ items })),
      http.put("/api/v1/todos/{todoId}/status", async ({ params, request, response }) => {
        const status = (await request.json()).status;
        const id = params.todoId;
        sent.push({ id, action: status });
        const prior = items.find((item) => item.id === id)!;
        const next =
          status === "open"
            ? { ...prior, status, closedAt: undefined, closedById: undefined, closedByName: undefined }
            : closed(prior, status);
        items = items.map((item) => (item.id === id ? next : item));
        if (id === a.id && sent.length === 1) await held;
        return response(200).json(next);
      }),
      http.put("/api/v1/todos/{todoId}/snooze", async ({ params, request, response }) => {
        const { days } = await request.json();
        sent.push({ id: params.todoId, action: `snooze:${days}` });
        const prior = items.find((item) => item.id === params.todoId)!;
        if (prior.status !== "open") return response(409).json(apiError("conflict"));
        const next = { ...prior, snoozedUntil: "2099-01-01", remindRound: prior.remindRound + 1 };
        items = items.map((item) => (item.id === next.id ? next : item));
        return response(200).json(next);
      }),
      http.patch("/api/v1/todos/{todoId}", async ({ params, request, response }) => {
        sent.push({ id: params.todoId, action: "edit" });
        const fields = await request.json();
        const prior = items.find((item) => item.id === params.todoId)!;
        const next = { ...prior, ...fields, version: prior.version + 1 };
        items = items.map((item) => (item.id === next.id ? next : item));
        return response(200).json(next);
      }),
    );
    try {
      const first = panel.getByRole("button", { name: "已处理：交水费" });
      await user.click(first);
      await waitFor(() => expect(sent).toEqual([{ id: "one", action: "done" }]));
      if (attempt === "repeat") await user.click(first);
      else {
        const menu = panel.getByRole("button", { name: "更多操作：交水费" });
        await user.click(menu);
        const action = screen.queryByRole("menuitem", {
          name: attempt === "ignore" ? "忽略" : attempt === "snooze" ? "推迟 7 天" : "编辑",
        });
        if (action) await user.click(action);
        if (attempt === "edit") {
          const dialog = screen.queryByRole("dialog", { name: "编辑待办" });
          if (dialog) {
            const form = within(dialog);
            await user.clear(form.getByRole("textbox", { name: "什么事" }));
            await user.type(form.getByRole("textbox", { name: "什么事" }), "交本月水费");
            await user.click(form.getByRole("button", { name: "保存" }));
            await waitFor(() => expect(screen.queryByRole("dialog", { name: "编辑待办" })).toBeNull());
          }
        }
      }
      // A separate task must remain actionable while the first response is delayed.
      await user.click(panel.getByRole("button", { name: "已处理：交电费" }));
      await waitFor(() => expect(sent).toContainEqual({ id: "two", action: "done" }));
      expect(sent.filter((x) => x.id === a.id)).toEqual([{ id: "one", action: "done" }]);
      // An authoritative read caused by the other task may already show the
      // first task closed; it remains locked until its own operation finishes.
      const reopen = await panel.findByRole("button", { name: "重新打开：交水费" });
      expect(reopen).toBeDisabled();
      expect(panel.getByRole("button", { name: "更多操作：交水费" })).toBeDisabled();
      await act(async () => release());
      await waitFor(() => expect(panel.getByRole("button", { name: "重新打开：交水费" })).toBeEnabled());
      expect(sent.filter((x) => x.id === a.id)).toEqual([{ id: "one", action: "done" }]);
      await user.click(panel.getByRole("button", { name: "重新打开：交水费" }));
      await waitFor(() =>
        expect(sent.filter((x) => x.id === a.id)).toEqual([
          { id: "one", action: "done" },
          { id: "one", action: "open" },
        ]),
      );
    } finally {
      release();
    }
  },
);
