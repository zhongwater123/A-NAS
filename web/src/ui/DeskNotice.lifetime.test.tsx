import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DeskNotice, type DeskNoticeLine } from "./DeskNotice";

describe("desktop notice lifetime", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  const tick = (milliseconds: number) => act(() => vi.advanceTimersByTime(milliseconds));
  function show() {
    const onHide = vi.fn();
    const onDismiss = vi.fn();
    const renderNotice = (
      lines: DeskNoticeLine[] = [{ key: "one", text: "First item", note: "Initial note" }],
      source = "Example",
      more = "One more",
      actionLabel = "Acknowledge",
    ) => (
      <DeskNotice
        label="Example notice"
        source={source}
        icon={<span />}
        lines={lines}
        more={more}
        action={{ label: actionLabel, onClick: vi.fn() }}
        onOpen={vi.fn()}
        onDismiss={onDismiss}
        onHide={onHide}
      />
    );
    const { rerender } = render(renderNotice());
    const outer = screen.getByRole("status").parentElement!;
    const close = screen.getByRole("button", { name: "关闭" });
    const open = screen.getByRole("button", { name: /去看看/ });
    return { onHide, onDismiss, rerender, renderNotice, outer, close, open };
  }

  it("retains notice with keyboard focus when the pointer leaves", () => {
    const { outer, close, onHide } = show();
    fireEvent.pointerEnter(outer);
    act(() => close.focus());
    fireEvent.pointerLeave(outer);
    tick(60_000);
    expect(onHide).not.toHaveBeenCalled();
    act(() => close.blur());
    tick(14_999);
    expect(onHide).not.toHaveBeenCalled();
    tick(1);
    expect(onHide).toHaveBeenCalledOnce();
  });

  it("retains notice with pointer present when focus moves inside and then outside", () => {
    const { outer, close, open, onHide } = show();
    fireEvent.pointerEnter(outer);
    act(() => close.focus());
    act(() => open.focus());
    expect(open).toHaveFocus();
    act(() => open.blur());
    tick(60_000);
    expect(onHide).not.toHaveBeenCalled();
    fireEvent.pointerLeave(outer);
    tick(14_999);
    expect(onHide).not.toHaveBeenCalled();
    tick(1);
    expect(onHide).toHaveBeenCalledOnce();
  });

  it.each([
    [
      "changed line text",
      [{ key: "one", text: "Revised item", note: "Initial note" }],
      "Example",
      "One more",
      "Acknowledge",
    ],
    ["changed note", [{ key: "one", text: "First item", note: "Revised note" }], "Example", "One more", "Acknowledge"],
    [
      "changed source",
      [{ key: "one", text: "First item", note: "Initial note" }],
      "Revised",
      "One more",
      "Acknowledge",
    ],
    [
      "changed overflow",
      [{ key: "one", text: "First item", note: "Initial note" }],
      "Example",
      "Two more",
      "Acknowledge",
    ],
    ["changed action", [{ key: "one", text: "First item", note: "Initial note" }], "Example", "One more", "Done"],
  ] as const)("restarts lifetime after %s", (_, lines, source, more, actionLabel) => {
    const { onHide, rerender, renderNotice } = show();
    tick(10_000);
    rerender(renderNotice([...lines], source, more, actionLabel));
    tick(5_000);
    expect(onHide).not.toHaveBeenCalled();
    tick(9_999);
    expect(onHide).not.toHaveBeenCalled();
    tick(1);
    expect(onHide).toHaveBeenCalledOnce();
  });

  it("does not restart for unchanged displayed text and callback identities", () => {
    const { onHide, rerender, renderNotice } = show();
    tick(10_000);
    rerender(renderNotice([{ key: "replaced", text: "First item", note: "Initial note" }]));
    tick(4_999);
    expect(onHide).not.toHaveBeenCalled();
    tick(1);
    expect(onHide).toHaveBeenCalledOnce();
  });

  it("retires old pointer and focus holds when no notice remains", () => {
    const { outer, close, onHide, rerender, renderNotice } = show();
    fireEvent.pointerEnter(outer);
    act(() => close.focus());
    rerender(renderNotice([]));
    expect(screen.queryByRole("status")).toBeNull();
    tick(60_000);
    expect(onHide).not.toHaveBeenCalled();
    rerender(renderNotice([{ key: "next", text: "Fresh item" }]));
    tick(14_999);
    expect(onHide).not.toHaveBeenCalled();
    tick(1);
    expect(onHide).toHaveBeenCalledOnce();
  });
});
