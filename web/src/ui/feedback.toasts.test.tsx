import { act, fireEvent, render, screen } from "@testing-library/react";
import { useLayoutEffect, useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { type Toast, useToasts } from "./feedback";

function fixture() {
  let send: (toast: Toast) => void = () => {};
  function Harness() {
    const { toast, element } = useToasts();
    send = toast;
    return element;
  }
  const view = render(<Harness />);
  return { ...view, add: (value: Toast) => send(value) };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it("keeps only timers for visible timed toasts during a batched burst", () => {
  const { add } = fixture();
  act(() => {
    for (let i = 0; i < 100; i++) add({ text: `result ${i}` });
  });
  expect(screen.getAllByRole("button", { name: "关闭提示" })).toHaveLength(3);
  expect(screen.getByText("result 99")).toBeVisible();
  expect(vi.getTimerCount()).toBe(3);
  act(() => vi.advanceTimersByTime(4500));
  expect(screen.queryByText("result 99")).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
});

it("cancels the timer on explicit dismissal without changing other lifetimes", () => {
  const { add } = fixture();
  act(() => {
    add({ text: "brief" });
    add({ text: "long", tone: "error" });
  });
  fireEvent.click(screen.getAllByRole("button", { name: "关闭提示" })[0]);
  expect(vi.getTimerCount()).toBe(1);
  act(() => vi.advanceTimersByTime(8999));
  expect(screen.getByText("long")).toBeVisible();
  act(() => vi.advanceTimersByTime(1));
  expect(screen.queryByText("long")).toBeNull();
});

it("holds opened details through newer toasts, and retires pending timers on unmount", () => {
  const { add, unmount } = fixture();
  act(() => add({ text: "held", details: ["reason"] }));
  fireEvent.click(screen.getByRole("button", { name: "原因" }));
  expect(vi.getTimerCount()).toBe(0);
  act(() => {
    add({ text: "long", tone: "error" });
    add({ text: "brief" });
    add({ text: "fresh" });
  });
  expect(screen.getByText("reason")).toBeVisible();
  expect(screen.queryByText("long")).toBeNull();
  expect(vi.getTimerCount()).toBe(2);
  act(() => vi.advanceTimersByTime(4500));
  expect(screen.getByText("held")).toBeVisible();
  expect(screen.queryByText("brief")).toBeNull();
  act(() => add({ text: "pending" }));
  unmount();
  expect(vi.getTimerCount()).toBe(0);
});

it("expires a toast enqueued in a child layout effect before the prior passive reconciliation", () => {
  function Child({ enqueue }: { enqueue: (toast: Toast) => void }) {
    useLayoutEffect(() => enqueue({ text: "new from layout" }), [enqueue]);
    return null;
  }
  function Harness() {
    const { toast, element } = useToasts();
    const [child, show] = useState(false);
    return (
      <>
        <button
          type="button"
          onClick={() => {
            toast({ text: "first" });
            show(true);
          }}
        >
          start
        </button>
        {child && <Child enqueue={toast} />}
        {element}
      </>
    );
  }
  render(<Harness />);
  fireEvent.click(screen.getByRole("button", { name: "start" }));
  expect(screen.getByText("first")).toBeVisible();
  expect(screen.getByText("new from layout")).toBeVisible();
  act(() => vi.advanceTimersByTime(4499));
  expect(screen.getByText("new from layout")).toBeVisible();
  act(() => vi.advanceTimersByTime(1));
  expect(screen.queryByText("new from layout")).toBeNull();
});
