import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import { scrollInside } from "../lib/scroll";
import { session } from "../test/fixtures";
import { todo, todosHandlers } from "../test/handlers/todos";
import { server } from "../test/server";
import { forgetTodos } from "./queries";
import { TodosPanel } from "./TodosPanel";

vi.mock("../lib/scroll", () => ({ scrollInside: vi.fn() }));

afterEach(() => {
  forgetTodos();
  vi.clearAllMocks();
});

it("scrolls to the same item again on a new show intent within the mark period", async () => {
  setSession(session({ id: "user:mom", username: "mom", role: "member" }));
  server.use(
    ...todosHandlers({
      todos: [todo({ id: "todo_alpha", title: "准备材料" }), todo({ id: "todo_beta", title: "查看日程" })],
    }).handlers,
  );
  const handled = vi.fn();
  const { rerender } = render(<TodosPanel userId="user:mom" onIntentHandled={handled} />);
  const alpha = (await screen.findByText("准备材料")).closest("li")!;
  const beta = (await screen.findByText("查看日程")).closest("li")!;
  const show = (todoId: string) => {
    const intent = { todoId };
    rerender(<TodosPanel userId="user:mom" intent={intent} onIntentHandled={handled} />);
    return intent;
  };
  const first = show("todo_alpha");
  await waitFor(() => expect(handled).toHaveBeenCalledWith(first));
  await waitFor(() => expect(scrollInside).toHaveBeenCalledTimes(1));
  expect(alpha).toHaveAttribute("aria-current", "true");
  const repeat = show("todo_alpha");
  await waitFor(() => expect(handled).toHaveBeenCalledWith(repeat));
  await waitFor(() => expect(scrollInside).toHaveBeenCalledTimes(2));
  expect(vi.mocked(scrollInside).mock.calls[1][1]).toBe(alpha);
  expect(alpha).toHaveAttribute("aria-current", "true");
  const other = show("todo_beta");
  await waitFor(() => expect(handled).toHaveBeenCalledWith(other));
  await waitFor(() => expect(scrollInside).toHaveBeenCalledTimes(3));
  expect(vi.mocked(scrollInside).mock.calls[2][1]).toBe(beta);
  expect(beta).toHaveAttribute("aria-current", "true");
  expect(alpha).not.toHaveAttribute("aria-current");
});
