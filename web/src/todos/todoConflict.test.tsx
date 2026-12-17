import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";

import { onSessionEnded, setSession } from "../api/client";
import { deferred } from "../test/deferred";
import { session } from "../test/fixtures";
import { todo, todosHandlers } from "../test/handlers/todos";
import { apiError, http, server } from "../test/server";
import type { TodoEdit } from "./api";
import { forgetTodos } from "./queries";
import { TodosPanel } from "./TodosPanel";

const account = "user:mom";
const before = todo({
  id: "todo_invoice",
  title: "交物业费",
  due: "2026-12-25",
  amountCents: 20_000,
  ownerId: "user:dad",
  version: 3,
});
const changed = () => Response.json(apiError("changed"), { status: 409 });
const list = (...items: ReturnType<typeof todo>[]) => Response.json({ items });
const unready = () => Response.json(apiError("family_unavailable"), { status: 503 });
const dialog = () => within(screen.getByRole("dialog", { name: "编辑待办" }));
const save = () => dialog().getByRole("button", { name: /^保存$/ });
const apply = () => dialog().getByRole("button", { name: "应用选择并继续编辑" });
const titleInput = () => dialog().getByRole("textbox", { name: "什么事" });
const amountInput = () => dialog().getByRole("textbox", { name: "金额（元）" });
const dueInput = () => dialog().getByLabelText("截止日");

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

beforeEach(() => setSession(session({ id: account, role: "member" })));

afterEach(() => {
  setSession();
  forgetTodos();
});

async function openEdit() {
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "更多操作：交物业费" }));
  await user.click(await screen.findByRole("menuitem", { name: "编辑" }));
  expect(await screen.findByRole("dialog", { name: "编辑待办" })).toBeVisible();
  return user;
}

it("asks on overlapping fields, keeps untouched values, and requires a fresh choice on another conflict", async () => {
  const fixture = todosHandlers();
  server.use(...fixture.handlers);
  const writes: TodoEdit[] = [];
  const fourth = {
    ...before,
    title: "家人改账单",
    category: "contract" as const,
    ownerId: "user:gone",
    ownerName: "之前的家人",
    status: "done" as const,
    closedAt: "2026-12-17T08:00:00Z",
    closedById: "user:dad",
    closedByName: "dad",
    version: 4,
  };
  const fifth = {
    ...fourth,
    title: "第三版待办",
    category: "insurance" as const,
    due: "2027-01-03",
    amountCents: 1500,
    version: 5,
  };
  let remote = before;
  server.use(
    http.get("/api/v1/todos", () => list(remote)),
    http.patch("/api/v1/todos/{todoId}", async ({ params, request, response }) => {
      expect(params.todoId).toBe(before.id);
      const update = await request.json();
      writes.push(update);
      if (writes.length < 3) {
        remote = writes.length === 1 ? fourth : fifth;
        return changed();
      }
      const { version, ...fields } = update;
      remote = {
        ...remote,
        ...fields,
        category: fields.category ?? "other",
        due: fields.due,
        ownerId: fields.ownerId,
        amountCents: fields.amountCents,
        version: version + 1,
      };
      return response(200).json(remote);
    }),
  );
  render(<TodosPanel userId={account} />);
  const user = await openEdit();
  const original = screen.getByRole("dialog", { name: "编辑待办" });
  fireEvent.change(titleInput(), { target: { value: "改交物业费" } });
  fireEvent.change(dueInput(), { target: { value: "" } });
  fireEvent.change(amountInput(), { target: { value: "0" } });
  await user.click(save());
  const review = await dialog().findByRole("region", { name: "最新版待办" });
  expect(within(review).getByText("家人改账单")).toBeVisible();
  expect(within(review).getByText("合同")).toBeVisible();
  expect(review).toHaveTextContent("已处理");
  expect(screen.getByRole("dialog", { name: "编辑待办" })).toBe(original);
  expect(titleInput()).toHaveValue("改交物业费");
  expect(save()).toBeDisabled();
  expect(apply()).toBeDisabled();

  await user.click(dialog().getByRole("radio", { name: "保留我的：改交物业费" }));
  await user.click(apply());
  expect(writes).toHaveLength(1);
  expect(titleInput()).toHaveFocus();
  expect(dialog().getByLabelText("类别")).toHaveValue("contract");
  expect(dialog().getByLabelText("谁的")).toHaveValue("user:gone");
  expect(dueInput()).toHaveValue("");
  expect(amountInput()).toHaveValue("0");

  await user.click(save());
  await dialog().findByText("第三版待办");
  expect(apply()).toBeDisabled();
  expect(dialog().getByRole("radio", { name: "保留我的：改交物业费" })).not.toBeChecked();
  await user.click(dialog().getByRole("radio", { name: "使用最新版：第三版待办" }));
  await user.click(dialog().getByRole("radio", { name: "保留我的：不限日期" }));
  await user.click(dialog().getByRole("radio", { name: /保留我的：.*0\.00/ }));
  await user.click(apply());
  expect(writes).toHaveLength(2);
  expect(titleInput()).toHaveValue("第三版待办");
  expect(dialog().getByLabelText("类别")).toHaveValue("insurance");
  expect(dueInput()).toHaveValue("");
  expect(amountInput()).toHaveValue("0");

  await user.click(save());
  await waitFor(() => expect(writes).toHaveLength(3));
  expect(writes[0]).toEqual({ title: "改交物业费", category: "bill", ownerId: "user:dad", amountCents: 0, version: 3 });
  expect(writes[1]).toEqual({
    title: "改交物业费",
    category: "contract",
    ownerId: "user:gone",
    amountCents: 0,
    version: 4,
  });
  expect(writes[2]).toEqual({
    title: "第三版待办",
    category: "insurance",
    ownerId: "user:gone",
    amountCents: 0,
    version: 5,
  });
  expect(await within(screen.getByRole("region", { name: "最近处理" })).findByText("第三版待办")).toBeVisible();
  expect(remote.status).toBe("done");
  expect(fixture.sent.status).toEqual([]);
  expect(fixture.sent.snoozed).toEqual([]);
  expect(fixture.sent.added).toEqual([]);
});

it("does not enable save on a failed, stale, or malformed conflict read and retries only GET", async () => {
  server.use(...todosHandlers().handlers);
  let reads = 0;
  const patches: TodoEdit[] = [];
  server.use(
    http.get("/api/v1/todos", () => {
      reads += 1;
      if (reads === 2) return unready();
      if (reads === 4) return Response.json({ items: [{ ...before, version: "4" }] });
      return reads < 5 ? list(before) : list({ ...before, category: "contract", version: 4 });
    }),
    http.patch("/api/v1/todos/{todoId}", async ({ request }) => {
      patches.push(await request.json());
      return changed();
    }),
  );
  render(<TodosPanel userId={account} />);
  const user = await openEdit();
  fireEvent.change(amountInput(), { target: { value: "" } });
  await user.click(save());

  for (const expected of [2, 3, 4]) {
    expect(await dialog().findByRole("alert")).toHaveTextContent("暂未读到更新的版本");
    expect(reads).toBe(expected);
    expect(save()).toBeDisabled();
    expect(amountInput()).toHaveValue("");
    expect(patches).toHaveLength(1);
    await user.click(dialog().getByRole("button", { name: "重新读取待办" }));
  }
  expect(await dialog().findByRole("region", { name: "最新版待办" })).toHaveTextContent("合同");
  expect(dialog().queryByRole("radio")).not.toBeInTheDocument();
  await user.click(apply());
  expect(amountInput()).toHaveValue("");
  expect(patches).toHaveLength(1);
  expect(reads).toBe(5);
});

it("keeps the draft out of reconciliation until the latest list meets the response and editor contracts", async () => {
  const fixture = todosHandlers();
  server.use(...fixture.handlers);
  const latest = { ...before, category: "contract" as const, version: 4 };
  const rejected = [
    Response.json({ items: [{ ...latest, source: undefined }] }),
    Response.json({ items: [{ ...latest, remindRound: undefined, createdAt: undefined }] }),
    Response.json({ items: [latest], extra: true }),
    Response.json({ items: [{ ...latest, due: "2027-02-29" }] }),
    list({ ...latest, createdAt: "2026-12-17" }),
    list({ ...latest, amountCents: Number.MAX_SAFE_INTEGER + 1 }),
    list({ ...latest, version: Number.MAX_SAFE_INTEGER + 1 }),
    list({ ...latest, title: "   " }),
    list(latest, { ...latest, title: "同编号的另一个" }),
    Response.json({ items: [latest] }, { status: 201 }),
  ];
  let reads = 0;
  const patches: TodoEdit[] = [];
  server.use(
    http.get("/api/v1/todos", () => {
      reads += 1;
      return reads === 1 ? list(before) : (rejected[reads - 2] ?? list(latest));
    }),
    http.patch("/api/v1/todos/{todoId}", async ({ request }) => {
      patches.push(await request.json());
      return changed();
    }),
  );

  render(<TodosPanel userId={account} />);
  const user = await openEdit();
  fireEvent.change(titleInput(), { target: { value: "本次物业费" } });
  await user.click(save());

  for (let attempt = 0; attempt < rejected.length; attempt += 1) {
    await waitFor(() => expect(reads).toBe(attempt + 2));
    expect(await dialog().findByRole("alert")).toHaveTextContent("暂未读到更新的版本");
    expect(titleInput()).toHaveValue("本次物业费");
    expect(save()).toBeDisabled();
    expect(dialog().queryByRole("region", { name: "最新版待办" })).not.toBeInTheDocument();
    expect(patches).toHaveLength(1);
    await user.click(dialog().getByRole("button", { name: "重新读取待办" }));
  }
  expect(await dialog().findByRole("region", { name: "最新版待办" })).toHaveTextContent("合同");
  expect(save()).toBeDisabled();
  expect(patches).toHaveLength(1);
  expect(fixture.sent.added).toEqual([]);
});

it.each([
  { owner: "", label: "empty" },
  { owner: undefined, label: "omitted" },
])("lets a valid newer version with $label owner advance only after explicit review and save", async ({ owner }) => {
  const fixture = todosHandlers();
  server.use(...fixture.handlers);
  const latest = {
    ...before,
    ownerId: owner,
    category: "contract" as const,
    due: "2028-02-29",
    amountCents: 0,
    version: 4,
    createdAt: "2026-12-17T10:00:00.123456789+08:00",
  };
  let remote = before;
  const patches: TodoEdit[] = [];
  server.use(
    http.get("/api/v1/todos", () => list(remote)),
    http.patch("/api/v1/todos/{todoId}", async ({ request, response }) => {
      const edit = await request.json();
      patches.push(edit);
      if (patches.length === 1) {
        remote = latest;
        return changed();
      }
      remote = { ...latest, title: edit.title, ownerId: edit.ownerId, version: 5 };
      return response(200).json(remote);
    }),
  );
  render(<TodosPanel userId={account} />);
  const user = await openEdit();
  fireEvent.change(titleInput(), { target: { value: "本次物业费" } });
  await user.click(save());

  expect(await dialog().findByRole("region", { name: "最新版待办" })).toHaveTextContent("全家");
  expect(save()).toBeDisabled();
  expect(patches).toHaveLength(1);
  await user.click(apply());
  expect(dialog().getByLabelText("谁的")).toHaveValue("");
  expect(amountInput()).toHaveValue("0");
  expect(dueInput()).toHaveValue("2028-02-29");
  expect(patches).toHaveLength(1);
  await user.click(save());
  await waitFor(() => expect(patches).toHaveLength(2));
  expect(patches[1]).toEqual({
    title: "本次物业费",
    category: "contract",
    due: "2028-02-29",
    amountCents: 0,
    version: 4,
  });
  expect(fixture.sent.added).toEqual([]);
});

it.each(["absent row", "denied list", "edit not found"] as const)(
  "does not display an inaccessible item's old values or let the draft save after %s",
  async (kind) => {
    const fixture = todosHandlers();
    server.use(...fixture.handlers);
    let reads = 0;
    let patches = 0;
    server.use(
      http.get("/api/v1/todos", () => {
        if (++reads === 1) return list(before);
        if (kind === "denied list") return Response.json(apiError("forbidden"), { status: 403 });
        return list(todo({ id: "todo_other", title: "另一条待办", version: 7 }));
      }),
      http.patch("/api/v1/todos/{todoId}", () => {
        patches += 1;
        return kind === "edit not found" ? Response.json(apiError("not_found"), { status: 404 }) : changed();
      }),
    );
    render(<TodosPanel userId={account} />);
    const user = await openEdit();
    fireEvent.change(titleInput(), { target: { value: "我写的标题" } });
    await user.click(save());
    expect(await dialog().findByRole("alert")).toHaveTextContent("暂时无法再读取这条待办");
    expect(dialog().getByText("我写的标题")).toBeVisible();
    expect(dialog().queryByRole("textbox")).not.toBeInTheDocument();
    expect(dialog().queryByText("2026-12-25")).not.toBeInTheDocument();
    expect(screen.queryByText("交物业费", { exact: true })).not.toBeInTheDocument();
    expect(dialog().queryByRole("button", { name: "保存" })).not.toBeInTheDocument();
    expect(patches).toBe(1);
    expect(reads).toBe(kind === "edit not found" ? 1 : 2);

    await user.click(dialog().getByRole("button", { name: "取消" }));
    const confirm = await screen.findByRole("alertdialog", { name: "放弃未保存的内容？" });
    expect(within(confirm).getByRole("button", { name: "继续编辑" })).toHaveFocus();
  },
);

it("does not bring a conflict draft or late response across accounts", async () => {
  server.use(...todosHandlers().handlers);
  const flight = deferred<Response>();
  let reads = 0;
  let patches = 0;
  let oldSignal: AbortSignal | undefined;
  server.use(
    http.get("/api/v1/todos", ({ request }) => {
      reads += 1;
      if (reads === 1) return list(before);
      if (reads === 2) {
        oldSignal = request.signal;
        return flight.promise;
      }
      return list(todo({ id: "todo_mine", title: "新账号待办" }));
    }),
    http.patch("/api/v1/todos/{todoId}", () => {
      patches += 1;
      return changed();
    }),
  );
  const view = render(<TodosPanel userId={account} />);
  const user = await openEdit();
  fireEvent.change(titleInput(), { target: { value: "老账号草稿" } });
  await user.click(save());
  await waitFor(() => expect(reads).toBe(2));

  setSession(session({ id: "user:next", role: "member" }, { csrfToken: "csrf-next" }));
  view.rerender(<TodosPanel userId="user:next" />);
  expect(await screen.findByText("新账号待办")).toBeVisible();
  expect(oldSignal?.aborted).toBe(true);
  await act(async () => flight.resolve(list({ ...before, title: "旧账号最新版", version: 4 })));
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(screen.queryByText("旧账号最新版")).not.toBeInTheDocument();
  expect(screen.queryByText("老账号草稿")).not.toBeInTheDocument();
  expect(patches).toBe(1);
});

it("retires the editor when its conflict read reports an expired session", async () => {
  server.use(...todosHandlers().handlers);
  let reads = 0;
  const ended = vi.fn(() => setSession());
  const stop = onSessionEnded(ended);
  server.use(
    http.get("/api/v1/todos", () =>
      ++reads === 1 ? list(before) : Response.json(apiError("authentication_required"), { status: 401 }),
    ),
    http.patch("/api/v1/todos/{todoId}", () => changed()),
  );
  try {
    render(<TodosPanel userId={account} />);
    const user = await openEdit();
    fireEvent.change(titleInput(), { target: { value: "我写的标题" } });
    await user.click(save());
    await waitFor(() => expect(ended).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.queryByText("我写的标题")).not.toBeInTheDocument();
    expect(screen.queryByText("交物业费", { exact: true })).not.toBeInTheDocument();
  } finally {
    stop();
  }
});
