import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { useRowFit } from "./useRowFit";

// jsdom lays nothing out: a row as wide as its window, and what it needs with
// all of it, without what it gives up first and without what it gives up next.
const needs = [600, 500, 400];
let room: number;
// The title's own width, and what the row leaves of it.
let title: { own: number; shown: number };
// What runs when the row's size changes.
let resized = () => {};

beforeEach(() => {
  room = 700;
  title = { own: 60, shown: 60 };
  vi.spyOn(Element.prototype, "clientWidth", "get").mockImplementation(function (this: Element) {
    return this.tagName === "H2" ? title.shown : room;
  });
  vi.spyOn(Element.prototype, "scrollWidth", "get").mockImplementation(function (this: Element) {
    return this.tagName === "H2" ? title.own : Math.max(room, needs[Number((this as HTMLElement).dataset.tight ?? 0)]);
  });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        resized = callback;
      }
      observe() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function Row({ name }: { name: string }) {
  return (
    <div ref={useRowFit()} role="toolbar">
      <h2>{name}</h2>
    </div>
  );
}
const tight = () => screen.getByRole("toolbar").dataset.tight;

it("gives up no more than the window's width asks for, and takes it back with the room", () => {
  render(<Row name="旅行" />);
  const tightAt = (width: number) => {
    room = width;
    resized();
    return tight();
  };
  expect([700, 550, 450, 700].map(tightAt)).toEqual([undefined, "1", "2", undefined]);
});

it("measures again when what the row holds changes, and makes room for a title cut short", () => {
  const { rerender } = render(<Row name="旅行" />);
  expect(tight()).toBeUndefined();
  title = { own: 300, shown: 70 };
  rerender(<Row name="国庆云南大理丽江全家旅行" />);
  expect(tight()).toBe("2");
  // A long name with enough of it in sight is left so.
  title = { own: 300, shown: 160 };
  rerender(<Row name="国庆云南大理丽江全家旅行照片" />);
  expect(tight()).toBeUndefined();
});
