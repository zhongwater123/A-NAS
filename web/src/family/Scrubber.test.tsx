import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { Scrubber } from "./Scrubber";

afterEach(() => vi.restoreAllMocks());

function mount() {
  const jump = vi.fn();
  render(<Scrubber now={12} active={6} filled={new Set([6])} onJump={jump} />);
  const slider = screen.getByRole("slider", { name: "按月龄跳转" });
  const track = slider.firstElementChild as HTMLElement;
  vi.spyOn(slider, "setPointerCapture").mockImplementation(() => undefined);
  vi.spyOn(track, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 20, 120));
  return { jump, slider };
}

it.each(["pointercancel", "lostpointercapture"])("ends the drag on %s and allows a new press", (end) => {
  const { jump, slider } = mount();
  fireEvent.pointerDown(slider, { pointerId: 1, clientY: 20 });
  fireEvent.pointerMove(slider, { pointerId: 1, clientY: 40 });
  expect(jump.mock.calls).toEqual([
    [10, true],
    [8, false],
  ]);

  fireEvent(slider, new PointerEvent(end, { bubbles: true, pointerId: 1 }));
  fireEvent.pointerMove(slider, { pointerId: 1, clientY: 80 });
  expect(jump.mock.calls).toEqual([
    [10, true],
    [8, false],
  ]);

  fireEvent.pointerDown(slider, { pointerId: 1, clientY: 100 });
  fireEvent.pointerMove(slider, { pointerId: 1, clientY: 90 });
  fireEvent.pointerUp(slider, { pointerId: 1 });
  fireEvent.pointerMove(slider, { pointerId: 1, clientY: 10 });
  expect(jump.mock.calls).toEqual([
    [10, true],
    [8, false],
    [2, true],
    [3, false],
  ]);
});

it("keeps keyboard navigation independent of hover", () => {
  const { jump, slider } = mount();
  fireEvent.pointerMove(slider, { pointerId: 1, clientY: 110 });
  fireEvent.keyDown(slider, { key: "ArrowUp" });
  fireEvent.keyDown(slider, { key: "ArrowDown" });
  expect(jump.mock.calls).toEqual([
    [7, true],
    [5, true],
  ]);
});

it("keeps a drag owned by the first touch until its own release", () => {
  const { jump, slider } = mount();
  fireEvent.pointerDown(slider, { pointerId: 1, pointerType: "touch", clientY: 20 });
  fireEvent.pointerDown(slider, { pointerId: 2, pointerType: "touch", clientY: 100 });
  fireEvent.pointerMove(slider, { pointerId: 2, pointerType: "touch", clientY: 90 });
  fireEvent.pointerCancel(slider, { pointerId: 2, pointerType: "touch" });
  fireEvent.pointerMove(slider, { pointerId: 1, pointerType: "touch", clientY: 40 });
  fireEvent.pointerUp(slider, { pointerId: 1, pointerType: "touch" });
  expect(jump.mock.calls).toEqual([
    [10, true],
    [8, false],
  ]);
});
