import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import { isoDate } from "../lib/time";
import { forgetPeople, rememberPerson } from "../people/people";
import { deferred } from "../test/deferred";
import { session } from "../test/fixtures";
import { todo, todosHandlers } from "../test/handlers/todos";
import { apiError, http, server } from "../test/server";
import type { Todo } from "./api";
import { forgetTodos, readAgain, todoClient } from "./queries";
import { TodosPanel } from "./TodosPanel";

// daysFromToday is a date relative to the day the test runs.
const daysFromToday = (days: number) => {
  const date = new Date();
  date.setDate(date.getDate() + days);
  return isoDate(date);
};

// Radix places its menus with ResizeObserver and pointer capture; jsdom has neither.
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

// The NAS LAN entry is HTTP: getRandomValues exists, randomUUID does not.
const getRandomValues = crypto.getRandomValues.bind(crypto);
beforeEach(() => {
  vi.stubGlobal("crypto", { getRandomValues });
  setSession(
    session(
      { id: "user:mom", username: "mom", role: "member" },
      { csrfToken: "csrf", expiresAt: "2026-11-01T00:00:00Z" },
    ),
  );
  rememberPerson({ id: "user:dad", username: "dad", nickname: "爸爸" });
});

afterEach(() => {
  vi.unstubAllGlobals();
  forgetPeople();
  forgetTodos();
});

const other = todo({ id: "todo_other", title: "交水费" });
const target = todo({ id: "todo_target", title: "换证件", due: daysFromToday(2) });
const account = "user:mom";
type Action = { id: string; kind: "status" | "snooze"; value: string | number };

async function tryMenu(user: ReturnType<typeof userEvent.setup>, title: string, label: string) {
  const trigger = screen.queryByRole("button", { name: `更多操作：${title}` });
  if (trigger && !trigger.hasAttribute("disabled") && trigger.getAttribute("aria-disabled") !== "true") {
    await user.click(trigger);
    const menu = screen.queryByRole("menu");
    if (menu) {
      const item = within(menu).queryByRole("menuitem", { name: label });
      if (item && item.getAttribute("aria-disabled") !== "true" && !item.hasAttribute("data-disabled")) {
        await user.click(item);
      } else await user.keyboard("{Escape}");
    }
  }
}
function fixture(unknown: boolean | "wrong-id" | "partial" = false) {
  let items = [target, other];
  const actions: Action[] = [];
  const reads: string[] = [];
  let failReads = false;
  const { promise: held, resolve: release } = deferred();
  const served = todosHandlers({ todos: items });
  server.use(...served.handlers);
  const save = (next: Todo) => {
    items = items.map((item) => (item.id === next.id ? next : item));
    return next;
  };
  let holdFirst = true;
  const selected = async (id: string) => {
    if (id === target.id && holdFirst) {
      holdFirst = false;
      await held;
      return unknown;
    }
    return false;
  };
  server.use(
    http.get("/api/v1/todos", ({ response }) => {
      reads.push(items.map((i) => `${i.id}:${i.status}:${i.remindRound}`).join(","));
      return failReads ? response(503).json(apiError("unavailable")) : response(200).json({ items });
    }),
    http.put("/api/v1/todos/{todoId}/status", async ({ params, request, response }) => {
      const { status } = await request.json();
      actions.push({ id: params.todoId, kind: "status", value: status });
      const old = items.find((i) => i.id === params.todoId)!;
      const next = save({
        ...old,
        status,
        snoozedUntil: undefined,
        closedAt: status === "open" ? undefined : new Date().toISOString(),
        closedById: status === "open" ? undefined : account,
        closedByName: status === "open" ? undefined : "mom",
        remindRound: status === "open" ? old.remindRound + 1 : old.remindRound,
      });
      const outcome = await selected(params.todoId);
      if (outcome === "wrong-id") return response(200).json({ ...next, id: "unrelated" });
      if (outcome === "partial") return response.untyped(HttpResponse.json(next, { status: 206 }));
      return outcome ? response.untyped(HttpResponse.error()) : response(200).json(next);
    }),
    http.put("/api/v1/todos/{todoId}/snooze", async ({ params, request, response }) => {
      const { days } = await request.json();
      actions.push({ id: params.todoId, kind: "snooze", value: days });
      const old = items.find((i) => i.id === params.todoId)!;
      if (old.status !== "open") return response(409).json(apiError("conflict"));
      const next = save({ ...old, snoozedUntil: daysFromToday(days), remindRound: old.remindRound + 1 });
      return (await selected(params.todoId)) ? response.untyped(HttpResponse.error()) : response(200).json(next);
    }),
  );
  const user = userEvent.setup();
  const view = render(<TodosPanel userId={account} />);
  return {
    view,
    user,
    actions,
    reads,
    release,
    items: () => items,
    setReadFailure: (value: boolean) => {
      failReads = value;
    },
  };
}
it("repeated snooze during held response only advances reminder round once", async () => {
  const { user, actions, release, items } = fixture();
  try {
    await screen.findByText(target.title);
    await tryMenu(user, target.title, "推迟 3 天");
    await waitFor(() => expect(actions).toEqual([{ id: target.id, kind: "snooze", value: 3 }]));
    await tryMenu(user, target.title, "推迟 3 天");
    await tryMenu(user, target.title, "推迟 7 天");
    expect(actions).toHaveLength(1);
    await act(async () => release());
    const waiting = await screen.findByRole("region", { name: "推迟中" });
    expect(within(waiting).getByText(target.title)).toBeVisible();
    expect(items()[0].remindRound).toBe(1);
    await waitFor(() => expect(screen.getByRole("button", { name: "更多操作：换证件" })).toBeEnabled());
    await tryMenu(user, target.title, "推迟 7 天");
    await waitFor(() => expect(actions).toHaveLength(2));
    expect(items()[0].remindRound).toBe(2);
  } finally {
    release();
  }
});
it.each([true, "wrong-id", "partial"] as const)(
  "unconfirmed applied done reads authoritative list and never repeats (%s)",
  async (outcome) => {
    const { user, actions, reads, release } = fixture(outcome);
    try {
      await user.click(await screen.findByRole("button", { name: "已处理：换证件" }));
      await waitFor(() => expect(actions).toHaveLength(1));
      await act(async () => release());
      const closed = await screen.findByRole("region", { name: "最近处理" });
      expect(within(closed).getByText(target.title)).toBeVisible();
      expect(reads.length).toBeGreaterThan(1);
      expect(await screen.findByText("操作结果未确认，已重新读取待办。")).toBeVisible();
      expect(screen.queryByText("已处理“换证件”")).toBeNull();
      expect(actions).toEqual([{ id: target.id, kind: "status", value: "done" }]);
    } finally {
      release();
    }
  },
);
it("pending snooze belongs to account and row after close/reopen", async () => {
  const { view, user, actions, release, items } = fixture();
  try {
    await screen.findByText(target.title);
    await tryMenu(user, target.title, "推迟 3 天");
    await waitFor(() => expect(actions).toHaveLength(1));
    view.unmount();
    render(<TodosPanel userId={account} />);
    const reopened = await screen.findByRole("region", { name: "推迟中" });
    expect(within(reopened).getByText(target.title)).toBeVisible();
    await tryMenu(user, target.title, "推迟 3 天");
    // Give any wrongly admitted request time to reach MSW before releasing the held one.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    expect(actions).toHaveLength(1);
    await act(async () => release());
    const waiting = await screen.findByRole("region", { name: "推迟中" });
    expect(within(waiting).getByText(target.title)).toBeVisible();
    expect(items()[0].remindRound).toBe(1);
    await waitFor(() =>
      expect(todoClient.getMutationCache().findAll({ mutationKey: ["todos", account, "row-action"] })).toHaveLength(0),
    );
  } finally {
    release();
  }
});

it("old account's delayed same-row completion cannot publish into new mounted account", async () => {
  const { view, user, actions, release } = fixture();
  const newItem = todo({ id: target.id, title: "修理门锁", version: 3 });
  let newReads = 0;
  try {
    await user.click(await screen.findByRole("button", { name: "已处理：换证件" }));
    await waitFor(() => expect(actions).toHaveLength(1));
    setSession(
      session(
        { id: "user:dad", username: "dad", role: "member" },
        { csrfToken: "csrf-new", expiresAt: "2026-11-01T00:00:00Z" },
      ),
    );
    server.use(
      http.get("/api/v1/todos", ({ response }) => {
        newReads++;
        return response(200).json({ items: [newItem] });
      }),
    );
    view.rerender(<TodosPanel userId="user:dad" />);
    expect(await screen.findByRole("button", { name: "已处理：修理门锁" })).toBeEnabled();
    await act(async () => release());
    await waitFor(() => expect(todoClient.isFetching()).toBe(0));
    expect(screen.getByRole("button", { name: "已处理：修理门锁" })).toBeEnabled();
    expect(screen.queryByText(target.title)).toBeNull();
    expect(actions).toHaveLength(1);
    expect(newReads).toBe(1);
  } finally {
    release();
  }
});

it("unknown receipt and failed authoritative read remain inert until explicit GET-only check", async () => {
  const { user, actions, reads, release, setReadFailure } = fixture(true);
  try {
    await user.click(await screen.findByRole("button", { name: "已处理：换证件" }));
    await waitFor(() => expect(actions).toHaveLength(1));
    setReadFailure(true);
    await act(async () => release());
    await waitFor(() => expect(reads.length).toBeGreaterThan(1));
    // No acceptance from stale rows. A second same-row write must not escape
    // while the query-only recovery is still unresolved.
    const retryDone = screen.queryByRole("button", { name: "已处理：换证件" });
    if (retryDone) await user.click(retryDone);
    await tryMenu(user, target.title, "忽略");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    expect(actions).toHaveLength(1);
    expect(screen.getByRole("button", { name: "已处理：交水费" })).toBeEnabled();
    setReadFailure(false);
    await user.click(await screen.findByRole("button", { name: /核对/ }));
    const closed = await screen.findByRole("region", { name: "最近处理" });
    expect(within(closed).getByText(target.title)).toBeVisible();
    expect(actions).toEqual([{ id: target.id, kind: "status", value: "done" }]);
    await waitFor(() => expect(within(closed).getByRole("button", { name: "重新打开：换证件" })).toBeEnabled());
  } finally {
    release();
  }
});

it("a list read admitted before confirmed status cannot publish its old row after receipt", async () => {
  const { user, actions, release, items } = fixture();
  const { promise: oldHeld, resolve: releaseOld } = deferred();
  let gets = 0;
  let oldest: AbortSignal | undefined;
  try {
    await screen.findByRole("button", { name: "已处理：换证件" });
    server.use(
      http.get("/api/v1/todos", async ({ response, request }) => {
        gets++;
        if (gets === 1) {
          const old = items().map((i) => ({ ...i }));
          oldest = request.signal;
          await oldHeld;
          return response(200).json({ items: old });
        }
        return response(200).json({ items: items() });
      }),
    );
    void readAgain(account);
    await waitFor(() => expect(gets).toBe(1));
    await user.click(screen.getByRole("button", { name: "已处理：换证件" }));
    await waitFor(() => expect(actions).toHaveLength(1));
    await act(async () => release());
    const closed = await screen.findByRole("region", { name: "最近处理" });
    expect(within(closed).getByText(target.title)).toBeVisible();
    await act(async () => releaseOld());
    await waitFor(() => expect(todoClient.isFetching()).toBe(0));
    expect(oldest?.aborted).toBe(true);
    expect(within(screen.getByRole("region", { name: "最近处理" })).getByText(target.title)).toBeVisible();
    expect(actions).toHaveLength(1);
  } finally {
    release();
    releaseOld();
  }
});

it.each([
  [409, "conflict", "这件事已经处理或忽略了，不能再推迟", true],
  [422, "validation_failed", "填写的内容不符合要求，请检查标题、日期、金额和“谁的”", false],
  [404, "not_found", "这件事已不存在", true],
] as const)(
  "keeps a definite %i refusal distinct from an unknown write (%s)",
  async (status, code, message, reread) => {
    const { user, reads, release } = fixture();
    let writes = 0;
    try {
      await screen.findByText(target.title);
      server.use(
        http.put("/api/v1/todos/{todoId}/snooze", ({ response }) => {
          writes++;
          return status === 409
            ? response(409).json(apiError(code))
            : status === 422
              ? response(422).json(apiError(code))
              : response(404).json(apiError(code));
        }),
      );
      await tryMenu(user, target.title, "推迟 3 天");
      expect(await screen.findByText(message)).toBeVisible();
      await waitFor(() => expect(screen.getByRole("button", { name: "更多操作：换证件" })).toBeEnabled());
      expect(screen.queryByRole("button", { name: /核对待办/ })).toBeNull();
      if (reread) await waitFor(() => expect(reads).toHaveLength(2));
      else expect(reads).toHaveLength(1);
      expect(writes).toBe(1);
    } finally {
      release();
    }
  },
);
