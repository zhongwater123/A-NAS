import { focusManager } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it } from "vitest";

import { setSession } from "../api/client";
import { formatYuan } from "../lib/money";
import { isoDate } from "../lib/time";
import { deferred } from "../test/deferred";
import { session } from "../test/fixtures";
import { todo, todosHandlers } from "../test/handlers/todos";
import { http, server } from "../test/server";
import type { Todo } from "./api";
import { forgetTodos } from "./queries";
import { TodosPanel } from "./TodosPanel";

it("keeps the newer observed todo edit when an earlier valid status receipt arrives", async () => {
  setSession(session({ id: "user:mom", username: "mom", role: "member" }));
  const original = todo({
    id: "todo_fixture",
    title: "Fixture original title",
    version: 2,
    amountCents: 10000,
    due: isoDate(new Date()),
  });
  let item: Todo = original;
  const held = deferred();
  const followup = deferred();
  const reads: number[] = [];
  const writes: string[] = [];
  const served = todosHandlers({ todos: [original] });
  server.use(...served.handlers);
  server.use(
    http.get("/api/v1/todos", async ({ response }) => {
      reads.push(item.version);
      if (reads.length >= 3) await followup.promise;
      return response(200).json({ items: [item] });
    }),
    http.put("/api/v1/todos/{todoId}/status", async ({ request, response }) => {
      const { status } = await request.json();
      writes.push(status);
      const receipt: Todo = {
        ...original,
        status,
        closedAt: new Date().toISOString(),
        closedById: "user:mom",
        closedByName: "mom",
      };
      item = receipt;
      await held.promise;
      return response(200).json(receipt);
    }),
  );
  const user = userEvent.setup();
  const mounted = render(<TodosPanel userId="user:mom" />);
  try {
    await user.click(await screen.findByRole("button", { name: "已处理：Fixture original title" }));
    await waitFor(() => expect(writes).toEqual(["done"]));
    // A newer edit from the service is observed by the ordinary focus refresh
    // before the earlier successful status response comes back.
    item = { ...item, version: 3, title: "Fixture updated title", amountCents: 20000 };
    act(() => focusManager.setFocused(false));
    act(() => focusManager.setFocused(true));
    const closed = await screen.findByRole("region", { name: "最近处理" });
    await within(closed).findByText("Fixture updated title");
    const row = within(closed).getByRole("listitem");
    expect(row).toHaveTextContent(formatYuan(20000));
    expect(reads).toEqual([2, 3]);
    await act(async () => held.resolve());
    await waitFor(() => expect(reads).toEqual([2, 3, 3]));
    await screen.findByText("已处理“Fixture original title”");
    expect.soft(within(closed).queryByText("Fixture updated title")).toBeInTheDocument();
    expect.soft(within(closed).queryByText("Fixture original title")).toBeNull();
    expect.soft(row).toHaveTextContent(formatYuan(20000));
    expect(writes).toEqual(["done"]);
    expect(served.sent.updated).toHaveLength(0);
  } finally {
    held.resolve();
    followup.resolve();
    mounted.unmount();
    focusManager.setFocused(undefined);
    forgetTodos();
    setSession();
  }
});
