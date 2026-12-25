import { act, fireEvent, render, screen } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useToasts } from "./workspace";

function Fixture({ onAction }: { onAction: () => void }) {
  const { toast, element } = useToasts("test-class");
  return (
    <>
      <button
        type="button"
        onClick={() => {
          for (let i = 1; i <= 100; i++) toast(`消息 ${i}`);
        }}
      >
        批量
      </button>
      <button type="button" onClick={() => toast("较早消息")}>
        较早
      </button>
      <button type="button" onClick={() => toast("较晚消息", "error", { label: "确认", run: onAction })}>
        较晚
      </button>
      {element}
    </>
  );
}

describe("workspace toast timer ownership", () => {
  afterEach(() => vi.useRealTimers());

  it("owns timers only for the last three visible messages after a burst", () => {
    vi.useFakeTimers();
    const { unmount } = render(
      <StrictMode>
        <Fixture onAction={() => {}} />
      </StrictMode>,
    );
    fireEvent.click(screen.getByRole("button", { name: "批量" }));
    expect(screen.getAllByRole("status").map((entry) => entry.textContent)).toEqual(["消息 98", "消息 99", "消息 100"]);
    expect(vi.getTimerCount()).toBe(3);
    act(() => vi.advanceTimersByTime(4499));
    expect(screen.getAllByRole("status")).toHaveLength(3);
    act(() => vi.advanceTimersByTime(1));
    expect(screen.queryAllByRole("status")).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
    unmount();
  });

  it("retires a dismissed timer and keeps the surviving toast's original deadline", () => {
    vi.useFakeTimers();
    const onAction = vi.fn();
    render(<Fixture onAction={onAction} />);
    fireEvent.click(screen.getByRole("button", { name: "较早" }));
    act(() => vi.advanceTimersByTime(1000));
    fireEvent.click(screen.getByRole("button", { name: "较晚" }));
    expect(vi.getTimerCount()).toBe(2);
    fireEvent.click(screen.getByRole("button", { name: "确认" }));
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(vi.getTimerCount()).toBe(1);
    act(() => vi.advanceTimersByTime(3499));
    expect(screen.getByRole("status")).toHaveTextContent("较早消息");
    act(() => vi.advanceTimersByTime(1));
    expect(screen.queryByRole("status")).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("preserves staggered success and error lifetimes and clears pending timers on unmount", () => {
    vi.useFakeTimers();
    const { unmount } = render(
      <StrictMode>
        <Fixture onAction={() => {}} />
      </StrictMode>,
    );
    fireEvent.click(screen.getByRole("button", { name: "较早" }));
    act(() => vi.advanceTimersByTime(1000));
    fireEvent.click(screen.getByRole("button", { name: "较晚" }));
    act(() => vi.advanceTimersByTime(3500));
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent("较晚消息");
    act(() => vi.advanceTimersByTime(3499));
    expect(screen.getByRole("alert")).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(1));
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "较晚" }));
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
