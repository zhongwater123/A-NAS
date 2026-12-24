import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import { isoDate } from "../lib/time";
import { forgetPeople, rememberPerson } from "../people/people";
import { session } from "../test/fixtures";
import { reminder, todo, todosHandlers } from "../test/handlers/todos";
import { apiError, http, server } from "../test/server";
import type { Todo, TodoFields } from "./api";
import { forgetTodos, todoClient } from "./queries";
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

const rent = todo({ id: "todo_rent", title: "交物业费", due: daysFromToday(2), amountCents: 12850 });
const passport = todo({ id: "todo_passport", title: "换护照", category: "id_document", ownerId: "user:dad" });
const checkup = todo({
  id: "todo_checkup",
  title: "体检复查",
  category: "medical",
  due: daysFromToday(1),
  snoozedUntil: daysFromToday(3),
});
const insurance = todo({
  id: "todo_insurance",
  title: "续车险",
  category: "insurance",
  status: "done",
  closedAt: new Date(Date.now() - 3 * 86_400_000).toISOString(),
  closedById: "user:gone",
  closedByName: "grandpa",
});

describe("TodosPanel", () => {
  it("shows what is open, what waits and what was closed, the urgent marked", async () => {
    // In the server's order: open by due date, undated last, then closed.
    const served = todosHandlers({ todos: [checkup, rent, passport, insurance] });
    server.use(...served.handlers);
    render(<TodosPanel userId="user:mom" />);

    const open = await screen.findByRole("region", { name: "待处理" });
    const rows = within(open).getAllByRole("listitem");
    expect(rows.map((row) => row.querySelector("strong")?.textContent)).toEqual(["交物业费", "换护照"]);
    expect(within(rows[0]).getByText("还有 2 天").className).toMatch(/urgent/);
    expect(within(rows[0]).getByText("缴费 · 全家 · ¥128.50")).toBeTruthy();
    expect(within(rows[1]).getByText("不限日期")).toBeTruthy();
    expect(within(rows[1]).getByText("换证 · 爸爸")).toBeTruthy();

    const waiting = screen.getByRole("region", { name: "推迟中" });
    expect(within(waiting).getByText(/^推迟到/)).toBeTruthy();
    expect(within(waiting).getByText("体检复查")).toBeTruthy();

    // A deleted account is named as it was.
    const closed = screen.getByRole("region", { name: "最近处理" });
    expect(within(closed).getByText("续保 · 全家 · grandpa 处理")).toBeTruthy();
    expect(within(closed).getByText("已处理 · 3 天前")).toBeTruthy();
  });

  it("says all is done when nothing is open", async () => {
    server.use(...todosHandlers({ todos: [] }).handlers);
    render(<TodosPanel userId="user:mom" />);
    expect(await screen.findByText("都处理完了")).toBeTruthy();
  });

  it("adds a to-do for the whole family once, with a request key and no scope", async () => {
    const served = todosHandlers({ todos: [] });
    server.use(...served.handlers);
    const user = userEvent.setup();
    render(<TodosPanel userId="user:mom" />);
    await user.click(await screen.findByRole("button", { name: "新建" }));
    const dialog = await screen.findByRole("dialog", { name: "新建待办" });
    const save = within(dialog).getByRole("button", { name: "保存" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);

    await user.type(within(dialog).getByRole("textbox", { name: "什么事" }), "交这个月的物业管理费");
    expect(within(dialog).getByText(/10\/10 个字/)).toBeTruthy();
    await user.type(within(dialog).getByRole("textbox", { name: "什么事" }), "用");
    expect(save.disabled).toBe(true);
    await user.clear(within(dialog).getByRole("textbox", { name: "什么事" }));
    await user.type(within(dialog).getByRole("textbox", { name: "什么事" }), "交物业费");
    await user.selectOptions(within(dialog).getByRole("combobox", { name: "类别" }), "bill");
    await within(dialog).findByRole("option", { name: "爸爸" });
    await user.selectOptions(within(dialog).getByRole("combobox", { name: "谁的" }), "user:dad");
    await user.type(within(dialog).getByRole("textbox", { name: "金额（元）" }), "128.5");
    fireEvent.change(within(dialog).getByLabelText("截止日"), { target: { value: daysFromToday(5) } });
    await user.click(save);

    await waitFor(() => expect(served.sent.added).toHaveLength(1));
    const [body] = served.sent.added as Array<Record<string, unknown>>;
    expect(body).toEqual({
      requestKey: expect.stringMatching(/^[0-9a-f-]{36}$/),
      title: "交物业费",
      category: "bill",
      due: daysFromToday(5),
      ownerId: "user:dad",
      amountCents: 12850,
    });
    expect(body).not.toHaveProperty("scope");
    expect(screen.queryByRole("dialog")).toBeNull();
    const open = screen.getByRole("region", { name: "待处理" });
    expect(within(open).getByText("交物业费")).toBeTruthy();
  });

  it("takes what is typed right after 新建 or 编辑", async () => {
    const served = todosHandlers({ todos: [rent] });
    server.use(...served.handlers);
    const user = userEvent.setup();
    render(<TodosPanel userId="user:mom" />);
    await user.click(await screen.findByRole("button", { name: "新建" }));
    const added = await screen.findByRole("dialog", { name: "新建待办" });
    await user.keyboard("交水费");
    await user.click(within(added).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(served.sent.added).toMatchObject([{ title: "交水费" }]));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // The menu it was chosen from gives the focus back to its button as it
    // closes, which must not take it from the dialog.
    await user.click(screen.getByRole("button", { name: "更多操作：交物业费" }));
    await user.click(await screen.findByRole("menuitem", { name: "编辑" }));
    const dialog = await screen.findByRole("dialog", { name: "编辑待办" });
    await waitFor(() => expect(within(dialog).getByRole("textbox", { name: "什么事" })).toHaveFocus());
  });

  it("asks before a to-do that was not saved is given up, and not when nothing changed", async () => {
    const served = todosHandlers({ todos: [rent] });
    server.use(...served.handlers);
    const user = userEvent.setup();
    render(<TodosPanel userId="user:mom" />);
    await user.click(await screen.findByRole("button", { name: "新建" }));
    let dialog = await screen.findByRole("dialog", { name: "新建待办" });
    await user.type(within(dialog).getByRole("textbox", { name: "什么事" }), "交水费");
    await user.click(within(dialog).getByRole("button", { name: "取消" }));
    expect(await screen.findByRole("alertdialog", { name: "放弃未保存的内容？" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "放弃" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(served.sent.added).toEqual([]);

    await user.click(screen.getByRole("button", { name: "更多操作：交物业费" }));
    await user.click(await screen.findByRole("menuitem", { name: "编辑" }));
    dialog = await screen.findByRole("dialog", { name: "编辑待办" });
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("marks done, ignores, snoozes and opens again", async () => {
    const served = todosHandlers({ todos: [rent, passport, insurance] });
    server.use(...served.handlers);
    const user = userEvent.setup();
    render(<TodosPanel userId="user:mom" />);

    await user.click(await screen.findByRole("button", { name: "已处理：交物业费" }));
    await waitFor(() => expect(served.sent.status).toEqual([{ todoId: "todo_rent", status: "done" }]));
    expect(await screen.findByText("已处理“交物业费”")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "更多操作：换护照" }));
    await user.click(await screen.findByRole("menuitem", { name: "推迟 7 天" }));
    await waitFor(() => expect(served.sent.snoozed).toEqual([{ todoId: "todo_passport", days: 7 }]));
    const waiting = await screen.findByRole("region", { name: "推迟中" });
    expect(within(waiting).getByText("换护照")).toBeTruthy();

    await user.click(within(waiting).getByRole("button", { name: "更多操作：换护照" }));
    await user.click(await screen.findByRole("menuitem", { name: "忽略" }));
    await waitFor(() => expect(served.sent.status).toContainEqual({ todoId: "todo_passport", status: "ignored" }));

    await user.click(screen.getByRole("button", { name: "重新打开：续车险" }));
    await waitFor(() => expect(served.sent.status).toContainEqual({ todoId: "todo_insurance", status: "open" }));
  });

  it("edits from the version it read, and reads again when someone saved first", async () => {
    const served = todosHandlers({ todos: [{ ...rent, version: 3 }] });
    server.use(...served.handlers);
    const user = userEvent.setup();
    render(<TodosPanel userId="user:mom" />);

    await user.click(await screen.findByRole("button", { name: "更多操作：交物业费" }));
    await user.click(await screen.findByRole("menuitem", { name: "编辑" }));
    const dialog = await screen.findByRole("dialog", { name: "编辑待办" });
    expect((within(dialog).getByRole("textbox", { name: "金额（元）" }) as HTMLInputElement).value).toBe("128.50");
    await user.clear(within(dialog).getByRole("textbox", { name: "金额（元）" }));
    await user.click(within(dialog).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(served.sent.updated).toHaveLength(1));
    expect(served.sent.updated[0]).toEqual({
      todoId: "todo_rent",
      body: { title: "交物业费", category: "bill", due: rent.due, version: 3 },
    });
    expect(await screen.findByText("已保存")).toBeTruthy();
    // The list is read again after the save; let that read finish first.
    await waitFor(() => expect(todoClient.isFetching()).toBe(0));

    let reads = 0;
    server.use(
      http.patch("/api/v1/todos/{todoId}", ({ response }) => response(409).json(apiError("changed"))),
      http.get("/api/v1/todos", ({ response }) => {
        reads += 1;
        return response(200).json({ items: [{ ...rent, title: "交水费", version: 5 }] });
      }),
    );
    await user.click(screen.getByRole("button", { name: "更多操作：交物业费" }));
    await user.click(await screen.findByRole("menuitem", { name: "编辑" }));
    await user.click(
      within(await screen.findByRole("dialog", { name: "编辑待办" })).getByRole("button", { name: "保存" }),
    );
    expect(await screen.findByText("别人刚改过这件事，已刷新，请再改一次")).toBeTruthy();
    expect(await screen.findByText("交水费")).toBeTruthy();
    expect(reads).toBe(1);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("edits a closed to-do where it is, keeping who closed it", async () => {
    const served = todosHandlers({ todos: [insurance] });
    server.use(...served.handlers);
    const user = userEvent.setup();
    render(<TodosPanel userId="user:mom" />);
    const closed = await screen.findByRole("region", { name: "最近处理" });
    await user.click(within(closed).getByRole("button", { name: "更多操作：续车险" }));
    await user.click(await screen.findByRole("menuitem", { name: "编辑" }));
    const dialog = await screen.findByRole("dialog", { name: "编辑待办" });
    await user.type(within(dialog).getByRole("textbox", { name: "金额（元）" }), "3200");
    await user.click(within(dialog).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(served.sent.updated).toHaveLength(1));
    expect(served.sent.status).toEqual([]);
    const after = screen.getByRole("region", { name: "最近处理" });
    expect(await within(after).findByText("续保 · 全家 · ¥3,200.00 · grandpa 处理")).toBeTruthy();
  });

  it("offers only active accounts, and keeps the owner a to-do already has", async () => {
    // grandpa's account is disabled: still a profile, no longer an owner.
    rememberPerson({ id: "user:grandpa", username: "grandpa" });
    const theirs = todo({ id: "todo_theirs", title: "换老花镜", ownerId: "user:grandpa", ownerName: "grandpa" });
    const served = todosHandlers({ todos: [rent, theirs] });
    server.use(...served.handlers);
    const user = userEvent.setup();
    render(<TodosPanel userId="user:mom" />);

    await user.click(await screen.findByRole("button", { name: "新建" }));
    let dialog = await screen.findByRole("dialog", { name: "新建待办" });
    await within(dialog).findByRole("option", { name: "爸爸" });
    const offered = (box: HTMLElement) =>
      within(within(box).getByRole("combobox", { name: "谁的" }))
        .getAllByRole("option")
        .map((option) => option.textContent);
    expect(offered(dialog)).toEqual(["全家", "爸爸", "mom"]);
    await user.click(within(dialog).getByRole("button", { name: "取消" }));

    await user.click(screen.getByRole("button", { name: "更多操作：换老花镜" }));
    await user.click(await screen.findByRole("menuitem", { name: "编辑" }));
    dialog = await screen.findByRole("dialog", { name: "编辑待办" });
    await within(dialog).findByRole("option", { name: "爸爸" });
    expect(offered(dialog)).toEqual(["全家", "爸爸", "mom", "grandpa"]);
    expect((within(dialog).getByRole("combobox", { name: "谁的" }) as HTMLSelectElement).value).toBe("user:grandpa");
  });

  it("acknowledges a reminder from the window", async () => {
    const due = reminder({ todoId: "todo_rent", due: rent.due });
    const served = todosHandlers({ todos: [rent], reminders: [due] });
    server.use(...served.handlers);
    const user = userEvent.setup();
    render(<TodosPanel userId="user:mom" />);
    const reminders = await screen.findByRole("region", { name: "要提醒的" });
    expect(within(reminders).getByText("还有 2 天")).toBeTruthy();
    await user.click(within(reminders).getByRole("button", { name: "知道了：交物业费" }));
    await waitFor(() => expect(served.sent.acknowledged).toEqual([[due.key]]));
    expect(screen.queryByRole("region", { name: "要提醒的" })).toBeNull();
  });

  it("shows the to-do another window asks for, and hands the request back", async () => {
    server.use(...todosHandlers({ todos: [rent, passport] }).handlers);
    const intent = { todoId: "todo_passport" };
    const onIntentHandled = vi.fn();
    render(<TodosPanel userId="user:mom" intent={intent} onIntentHandled={onIntentHandled} />);
    await waitFor(() => expect(onIntentHandled).toHaveBeenCalledWith(intent));
    const row = (await screen.findByText("换护照")).closest("li");
    await waitFor(() => expect(row?.getAttribute("aria-current")).toBe("true"));
  });

  it.each([true, false])("marks a cached list stale after a failed background read (rows=%s)", async (withRows) => {
    const served = todosHandlers({ todos: withRows ? [rent] : [] });
    server.use(...served.handlers);
    render(<TodosPanel userId="user:mom" />);
    expect(await screen.findByText(withRows ? "交物业费" : "都处理完了")).toBeTruthy();

    let reads = 0;
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.get("/api/v1/todos", async ({ response }) => {
        reads++;
        if (reads <= 2) return response(503).json(apiError("family_unavailable"));
        await held;
        return response(200).json({ items: [passport] });
      }),
    );
    await todoClient.invalidateQueries({ queryKey: ["todos", "user:mom", "list"] });
    expect(reads).toBe(2);
    expect(await screen.findByText("刷新失败，以下为上次读取的待办")).toBeTruthy();
    expect(screen.getByText(withRows ? "交物业费" : "都处理完了")).toBeTruthy();
    const retry = screen.getByRole("button", { name: "重试刷新" });
    try {
      fireEvent.click(retry);
      await waitFor(() => expect(reads).toBe(3));
      expect(retry).toBeDisabled();
      fireEvent.click(retry);
      expect(reads).toBe(3);
    } finally {
      release();
    }
    expect(await screen.findByText("换护照")).toBeTruthy();
    expect(screen.queryByText("刷新失败，以下为上次读取的待办")).toBeNull();
    expect(served.sent.added).toEqual([]);
    expect(served.sent.status).toEqual([]);
    expect(served.sent.snoozed).toEqual([]);
  });

  it.each([true, false])("retains keyboard focus across stale retry (move focus=%s)", async (moveFocus) => {
    const user = userEvent.setup();
    const withRows = true;
    const served = todosHandlers({ todos: withRows ? [rent] : [] });
    server.use(...served.handlers);
    render(<TodosPanel userId="user:mom" />);
    expect(await screen.findByText(withRows ? "交物业费" : "都处理完了")).toBeTruthy();

    let reads = 0;
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.get("/api/v1/todos", async ({ response }) => {
        reads++;
        if (reads <= 2) return response(503).json(apiError("family_unavailable"));
        await held;
        return response(200).json({ items: [passport] });
      }),
    );
    await todoClient.invalidateQueries({ queryKey: ["todos", "user:mom", "list"] });
    expect(reads).toBe(2);
    expect(await screen.findByText("刷新失败，以下为上次读取的待办")).toBeTruthy();
    expect(screen.getByText(withRows ? "交物业费" : "都处理完了")).toBeTruthy();
    const retry = screen.getByRole("button", { name: "重试刷新" });
    try {
      retry.focus();
      expect(retry).toHaveFocus();
      await user.keyboard("{Enter}");
      await waitFor(() => expect(reads).toBe(3));
      expect(retry).toBeDisabled();
      if (moveFocus) screen.getByRole("button", { name: "新建" }).focus();
      expect(reads).toBe(3);
    } finally {
      release();
    }
    expect(await screen.findByText("换护照")).toBeTruthy();
    expect(screen.queryByText("刷新失败，以下为上次读取的待办")).toBeNull();
    if (moveFocus) expect(screen.getByRole("button", { name: "新建" })).toHaveFocus();
    else expect(screen.getByRole("heading", { name: "待办" })).toHaveFocus();
    expect(served.sent.added).toEqual([]);
    expect(served.sent.status).toEqual([]);
    expect(served.sent.snoozed).toEqual([]);
  });

  it("explains a disk that is not ready in its own words", async () => {
    server.use(
      http.get("/api/v1/todos", ({ response }) => response(503).json(apiError("family_unavailable"))),
      http.get("/api/v1/todos/reminders", ({ response }) => response(503).json(apiError("family_unavailable"))),
    );
    render(<TodosPanel userId="user:mom" />);
    expect(await screen.findByText("待办暂时不可用（数据盘未就绪），请稍后再试")).toBeTruthy();
    // Only the window's own heading; how the to-dos work is in the spec, not under the title.
    expect(screen.getByRole("heading", { name: "待办" }).nextElementSibling?.tagName).toBe("BUTTON");
    expect(screen.getByRole("button", { name: "重试" })).toBeTruthy();
  });
});

// The real endpoint returns the row found by the same create key, including
// any later family edit. A transport error, or the web entry's 502, can arrive
// after that row is stored.
async function openCreateWithLostReceipt({ committed = true, lost = 1, badGateway = false } = {}) {
  const defaults = todosHandlers({ todos: [] });
  const rows = new Map<string, Todo>();
  const posted: TodoFields[] = [];
  const patched: { id: string; version: number }[] = [];
  server.use(
    http.get("/api/v1/todos", ({ response }) => response(200).json({ items: [...rows.values()] })),
    http.post("/api/v1/todos", async ({ request, response }) => {
      const body = await request.json();
      posted.push(body);
      const { requestKey, ...fields } = body;
      if (!requestKey) return response(422).json(apiError("validation_failed"));
      if (posted.length === 1 && !committed) return HttpResponse.error();
      const item = rows.get(requestKey) ?? todo({ id: `todo_${rows.size + 1}`, ...fields });
      rows.set(requestKey, item);
      if (posted.length > lost) return response(201).json(item);
      // The contract does not list what Caddy answers while the service is away.
      return badGateway ? response.untyped(new HttpResponse(null, { status: 502 })) : HttpResponse.error();
    }),
    http.patch("/api/v1/todos/{todoId}", async ({ params, request, response }) => {
      const { version, ...fields } = await request.json();
      patched.push({ id: params.todoId, version });
      const row = [...rows].find(([, item]) => item.id === params.todoId);
      if (!row || row[1].version !== version) return response(409).json(apiError("changed"));
      const saved = todo({ id: row[1].id, ...fields, version: version + 1 });
      rows.set(row[0], saved);
      return response(200).json(saved);
    }),
    ...defaults.handlers,
  );
  const user = userEvent.setup();
  render(<TodosPanel userId="user:mom" />);
  await user.click(await screen.findByRole("button", { name: "新建" }));
  const dialog = within(await screen.findByRole("dialog", { name: "新建待办" }));
  await user.type(dialog.getByRole("textbox", { name: "什么事" }), "交物业费");
  const date = dialog.getByLabelText("截止日");
  const amount = dialog.getByRole("textbox", { name: "金额（元）" });
  const earlier = daysFromToday(5);
  fireEvent.change(date, { target: { value: earlier } });
  const save = async () => {
    await user.click(dialog.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: /正在保存/ })).toBeNull());
  };
  await save();
  await dialog.findByText(badGateway ? /请求失败/ : /连接中断/);
  expect(posted).toHaveLength(1);
  const current = () => {
    expect(rows.size).toBe(1);
    return [...rows.values()][0];
  };
  const changeOnServer = (change: Partial<Todo>) => {
    rows.set(posted[0].requestKey!, { ...current(), ...change });
  };
  const expectSameCreate = (count: number) => {
    expect(posted).toHaveLength(count);
    expect(posted.map((body) => body.requestKey)).toEqual(Array.from({ length: count }, () => posted[0].requestKey));
    expect(posted[0].requestKey).toEqual(expect.any(String));
  };
  return { user, dialog, date, amount, earlier, save, posted, patched, current, changeOnServer, expectSameCreate };
}

describe("to-do create receipts", () => {
  it("keeps corrected dates and does not send an update before explicit editing and saving", async () => {
    const flow = await openCreateWithLostReceipt();
    const corrected = daysFromToday(9);
    fireEvent.change(flow.date, { target: { value: corrected } });
    await flow.save();

    flow.expectSameCreate(2);
    expect(flow.current().due).toBe(flow.earlier);
    expect(flow.posted[1]).toMatchObject({ due: corrected });
    expect(flow.patched).toEqual([]);
    expect(screen.getByRole("dialog", { name: "新建待办" })).toBeTruthy();
    expect(flow.dialog.getByRole("alert")).toHaveTextContent("待办已存在");
    expect(screen.queryByText("已新建“交物业费”")).toBeNull();
    expect(flow.date).toHaveValue(corrected);
    expect(flow.dialog.queryByRole("button", { name: "保存" })).toBeNull();
    const form = flow.date.closest("form");
    expect(form).not.toBeNull();
    fireEvent.submit(form!); // Enter must not try another POST or switch to PATCH.
    flow.expectSameCreate(2);
    expect(flow.patched).toEqual([]);

    await flow.user.click(flow.dialog.getByRole("button", { name: "编辑已存在待办" }));
    const edit = within(await screen.findByRole("dialog", { name: "编辑待办" }));
    expect(edit.getByLabelText("截止日")).toHaveValue(corrected);
    expect(edit.getByRole("textbox", { name: "什么事" })).toHaveFocus();
    // Saving now edits that to-do, so the warning about the last save is gone.
    expect(edit.queryByRole("alert")).toBeNull();
    expect(edit.getByText(/重试时查到的内容/)).toBeTruthy();
    expect(flow.patched).toEqual([]);
    await flow.user.click(edit.getByRole("button", { name: "保存" }));

    expect(await screen.findByText("已保存")).toBeTruthy();
    expect(flow.patched).toEqual([{ id: "todo_1", version: 1 }]);
    expect(flow.current().due).toBe(corrected);
    flow.expectSameCreate(2);
  });

  it("keeps a corrected draft when the first answer was the web entry's 502", async () => {
    const flow = await openCreateWithLostReceipt({ badGateway: true });
    fireEvent.change(flow.amount, { target: { value: "20" } });
    await flow.save();

    flow.expectSameCreate(2);
    expect(await flow.dialog.findByRole("button", { name: "编辑已存在待办" })).toBeTruthy();
    expect(flow.amount).toHaveValue("20");
    expect(screen.queryByText("已新建“交物业费”")).toBeNull();
    expect(flow.patched).toEqual([]);
  });

  it("does not equate zero with an omitted amount on the current returned version", async () => {
    const flow = await openCreateWithLostReceipt();
    // Another account can edit a row to identical fields and increment its version.
    flow.changeOnServer({ version: 2 });
    fireEvent.change(flow.amount, { target: { value: "0" } });
    await flow.save();

    expect(flow.current().amountCents).toBeUndefined();
    expect(flow.posted[1]).toMatchObject({ amountCents: 0 });
    expect(await flow.dialog.findByRole("alert")).toHaveTextContent("待办已存在");
    expect(flow.dialog.getByText(/重试时查到的内容/)).toHaveTextContent("未填金额");
    expect(flow.amount).toHaveValue("0");
    await flow.user.click(flow.dialog.getByRole("button", { name: "编辑已存在待办" }));
    expect(flow.patched).toEqual([]);
    await flow.save();
    expect(await screen.findByText("已保存")).toBeTruthy();
    expect(flow.patched).toEqual([{ id: "todo_1", version: 2 }]);
    expect(flow.current()).toMatchObject({ version: 3, amountCents: 0 });
    flow.expectSameCreate(2);
  });

  it("lets the user cancel with the confirmed current row in the list", async () => {
    const flow = await openCreateWithLostReceipt();
    flow.changeOnServer({ title: "本月物业费", version: 2 });
    fireEvent.change(flow.amount, { target: { value: "20" } });
    await flow.save();

    expect(await flow.dialog.findByRole("alert")).toHaveTextContent("待办已存在");
    expect(flow.dialog.getByText(/重试时查到的内容/)).toHaveTextContent("本月物业费");
    expect(flow.dialog.getByRole("textbox", { name: "什么事" })).toHaveValue("交物业费");
    await flow.user.click(flow.dialog.getByRole("button", { name: "取消" }));
    await flow.user.click(await screen.findByRole("button", { name: "放弃" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(await within(screen.getByRole("region", { name: "待处理" })).findByText("本月物业费")).toBeTruthy();
    expect(flow.patched).toEqual([]);
    flow.expectSameCreate(2);
  });

  it("keeps real edits, including zero, if an existing row changes after a lost create receipt", async () => {
    const flow = await openCreateWithLostReceipt();
    flow.changeOnServer({ title: "本月物业费", version: 2 });
    fireEvent.change(flow.amount, { target: { value: "0" } });
    await flow.save();
    await flow.user.click(await flow.dialog.findByRole("button", { name: "编辑已存在待办" }));
    flow.changeOnServer({ title: "新的物业费", version: 3 });
    await flow.save();

    const latest = await screen.findByRole("region", { name: "最新版待办" });
    expect(within(latest).getByText("新的物业费")).toBeTruthy();
    const edit = within(screen.getByRole("dialog", { name: "编辑待办" }));
    expect(edit.getByRole("textbox", { name: "金额（元）" })).toHaveValue("0");
    expect(edit.getByRole("button", { name: "保存" })).toBeDisabled();
    expect(flow.current()).toMatchObject({ title: "新的物业费", version: 3 });
    expect(flow.current().amountCents).toBeUndefined();
    expect(flow.patched).toEqual([{ id: "todo_1", version: 2 }]);
    flow.expectSameCreate(2);

    await flow.user.click(edit.getByRole("radio", { name: "使用最新版：新的物业费" }));
    await flow.user.click(edit.getByRole("button", { name: "应用选择并继续编辑" }));
    expect(flow.patched).toEqual([{ id: "todo_1", version: 2 }]);
    await flow.user.click(edit.getByRole("button", { name: "保存" }));
    expect(await screen.findByText("已保存")).toBeTruthy();
    expect(flow.current()).toMatchObject({ title: "新的物业费", version: 4, amountCents: 0 });
    expect(flow.patched).toEqual([
      { id: "todo_1", version: 2 },
      { id: "todo_1", version: 3 },
    ]);
    flow.expectSameCreate(2);
  });

  it("checks an unchanged draft against a shared item edited after a lost response", async () => {
    const flow = await openCreateWithLostReceipt();
    flow.changeOnServer({ title: "家人改过的名称", version: 2 });
    await flow.save();
    expect(await flow.dialog.findByRole("alert")).toHaveTextContent("待办已存在");
    expect(flow.dialog.getByText(/重试时查到的内容/)).toHaveTextContent("家人改过的名称");
    expect(flow.patched).toEqual([]);
  });

  it("checks a repeated edited submission even when its last unconfirmed body was identical", async () => {
    const flow = await openCreateWithLostReceipt({ lost: 2 });
    fireEvent.change(flow.amount, { target: { value: "30" } });
    await flow.save();
    await flow.dialog.findByText(/连接中断/);
    await flow.save();

    flow.expectSameCreate(3);
    expect(flow.posted[1]).toEqual(flow.posted[2]);
    expect(flow.current().amountCents).toBeUndefined();
    expect(await flow.dialog.findByRole("alert")).toHaveTextContent("待办已存在");
    expect(flow.patched).toEqual([]);
  });

  it.each([true, false])("still closes a matching retry (first attempt saved: %s)", async (committed) => {
    const flow = await openCreateWithLostReceipt({ committed });
    if (!committed) {
      fireEvent.change(flow.date, { target: { value: "" } });
      fireEvent.change(flow.amount, { target: { value: "0" } });
    }
    await flow.save();
    flow.expectSameCreate(2);
    expect(flow.current().due).toBe(committed ? flow.earlier : undefined);
    expect(flow.current().amountCents).toBe(committed ? undefined : 0);
    expect(flow.posted[1]).not.toHaveProperty("ownerId");
    expect(flow.patched).toEqual([]);
    expect(await screen.findByText("已新建“交物业费”")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("still accepts normalization and a zero amount on the first save", async () => {
    const served = todosHandlers({ todos: [] });
    server.use(...served.handlers);
    const user = userEvent.setup();
    render(<TodosPanel userId="user:mom" />);
    await user.click(await screen.findByRole("button", { name: "新建" }));
    const dialog = within(await screen.findByRole("dialog", { name: "新建待办" }));
    await user.type(dialog.getByRole("textbox", { name: "什么事" }), "  交物业费  ");
    await user.type(dialog.getByRole("textbox", { name: "金额（元）" }), "0.00");
    await user.click(dialog.getByRole("button", { name: "保存" }));
    expect(await screen.findByText("已新建“交物业费”")).toBeTruthy();
    expect(served.sent.added).toEqual([
      { requestKey: expect.any(String), title: "交物业费", category: "other", amountCents: 0 },
    ]);
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
