import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useRowFit } from "./useRowFit";

// A row as wide as its window, and what it needs with all of it, without what
// it gives up first and without what it gives up next. jsdom lays nothing out.
let room = 700;
let needs = [600, 500, 400];
// The title's own width, and what the row leaves of it.
let title = { own: 60, shown: 60 };
// What runs when the row's size changes.
let resized = () => {};

beforeEach(() => {
  const level = (row: Element) => Number((row as HTMLElement).dataset.tight ?? 0);
  const stub = (name: "clientWidth" | "scrollWidth", heading: () => number, row: (element: Element) => number) =>
    vi.spyOn(Element.prototype, name, "get").mockImplementation(function (this: Element) {
      return this.tagName === "H2" ? heading() : row(this);
    });
  stub(
    "clientWidth",
    () => title.shown,
    () => room,
  );
  stub(
    "scrollWidth",
    () => title.own,
    (row) => Math.max(room, needs[level(row)]),
  );
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        resized = callback;
      }
      observe() {
        /* the test says when */
      }
      disconnect() {
        /* none */
      }
    },
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function Row({ name }: { name: string }) {
  const row = useRowFit();
  return (
    <div ref={row} role="toolbar">
      <h2>{name}</h2>
    </div>
  );
}
const tight = () => screen.getByRole("toolbar").dataset.tight;

describe("useRowFit", () => {
  it("gives up no more than the window's width asks for, and takes it back with the room", () => {
    [room, needs, title] = [700, [600, 500, 400], { own: 60, shown: 60 }];
    render(<Row name="旅行" />);
    expect(tight()).toBeUndefined();
    room = 550;
    resized();
    expect(tight()).toBe("1");
    room = 450;
    resized();
    expect(tight()).toBe("2");
    room = 700;
    resized();
    expect(tight()).toBeUndefined();
  });

  it("measures again when what the row holds changes, and makes room for a title cut short", () => {
    [room, needs, title] = [700, [600, 500, 400], { own: 60, shown: 60 }];
    const { rerender } = render(<Row name="旅行" />);
    expect(tight()).toBeUndefined();
    // A long name is cut short; one with enough of it in sight is left so.
    title = { own: 300, shown: 70 };
    rerender(<Row name="国庆云南大理丽江全家旅行" />);
    expect(tight()).toBe("2");
    title = { own: 300, shown: 160 };
    rerender(<Row name="国庆云南大理丽江全家旅行照片" />);
    expect(tight()).toBeUndefined();
  });
});
