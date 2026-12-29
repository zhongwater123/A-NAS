import { fireEvent, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { expect, it, vi } from "vitest";

import { sizedScrollers } from "../test/layout";
import type { Entry } from "./layout";
import { PhotoScroller } from "./PhotoScroller";

sizedScrollers({ height: 640, width: 1000 });

const entries: Entry[] = Array.from({ length: 6 }, (_, index) => {
  const month = `2025-0${6 - index}`;
  return [
    { kind: "month", month, key: month, size: 64, label: month, photos: 70, videos: 0 },
    { kind: "placeholder", month, key: `${month}:pending`, label: month, size: 600, photos: 70, failed: false },
  ];
}).flat() as Entry[];

function Fixture() {
  const scrollRef = useRef<HTMLDivElement>(null);
  return (
    <PhotoScroller
      entries={entries}
      scrollRef={scrollRef}
      topInset={32}
      inset={16}
      renderTile={() => null}
      renderEntry={(entry) => entry.label}
      scrubber
    />
  );
}

function setup() {
  render(<Fixture />);
  const rail = screen.getByRole("scrollbar", { name: "时间轴" });
  const scroller = document.getElementById(rail.getAttribute("aria-controls")!)!;
  vi.spyOn(rail, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 20, 592));
  return { rail, scroller };
}

it("ends dragging when pointer capture is lost, without breaking the next drag or keyboard navigation", () => {
  const { rail, scroller } = setup();
  fireEvent.pointerDown(rail, { pointerId: 1, button: 0, clientY: 200 });
  fireEvent.pointerMove(rail, { pointerId: 1, clientY: 250 });
  const moved = scroller.scrollTop;
  expect(moved).toBeGreaterThan(0);
  fireEvent.lostPointerCapture(rail, { pointerId: 1 });
  fireEvent.pointerMove(rail, { pointerId: 1, clientY: 400 });
  expect(scroller.scrollTop).toBe(moved);
  fireEvent.pointerDown(rail, { pointerId: 2, button: 0, clientY: 450 });
  fireEvent.pointerMove(rail, { pointerId: 2, clientY: 500 });
  expect(scroller.scrollTop).toBeGreaterThan(moved);
  fireEvent.pointerUp(rail, { pointerId: 2 });
  fireEvent.keyDown(rail, { key: "Home" });
  expect(scroller.scrollTop).toBe(0);
});

it("lets only the original touch move or end its drag", () => {
  const { rail, scroller } = setup();
  fireEvent.pointerDown(rail, { pointerId: 7, pointerType: "touch", button: 0, clientY: 180 });
  fireEvent.pointerMove(rail, { pointerId: 7, pointerType: "touch", clientY: 230 });
  const moved = scroller.scrollTop;
  expect(moved).toBeGreaterThan(0);
  fireEvent.pointerDown(rail, { pointerId: 8, pointerType: "touch", button: 0, clientY: 400 });
  fireEvent.pointerMove(rail, { pointerId: 8, pointerType: "touch", clientY: 420 });
  expect(scroller.scrollTop).toBe(moved);
  fireEvent.pointerCancel(rail, { pointerId: 8, pointerType: "touch" });
  fireEvent.pointerMove(rail, { pointerId: 7, pointerType: "touch", clientY: 320 });
  expect(scroller.scrollTop).toBeGreaterThan(moved);
  fireEvent.pointerCancel(rail, { pointerId: 7, pointerType: "touch" });
  const final = scroller.scrollTop;
  fireEvent.pointerMove(rail, { pointerId: 7, pointerType: "touch", clientY: 400 });
  expect(scroller.scrollTop).toBe(final);
});
