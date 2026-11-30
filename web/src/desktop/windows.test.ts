import { describe, expect, it } from "vitest";

import { closedWindow, fitBounds, MIN_WINDOW, type WindowAction, type WindowModel, windowReducer } from "./windows";

const bounds = { x: 200, y: 60, width: 900, height: 600 };
const desktop = (): WindowModel[] => [closedWindow("files", bounds), closedWindow("trash", bounds)];
const run = (actions: WindowAction[], start = desktop()) => actions.reduce(windowReducer, start);

describe("window reducer", () => {
  it("returns the same state for actions that change nothing", () => {
    const state = run([
      { type: "open", id: "files" },
      { type: "open", id: "trash" },
    ]);
    const unchanged: WindowAction[] = [
      // trash is on top already
      { type: "focus", id: "trash" },
      { type: "open", id: "trash" },
      { type: "move", id: "trash", x: bounds.x, y: bounds.y },
      { type: "resize", id: "files", width: bounds.width, height: bounds.height },
      { type: "restore", ids: [] },
    ];
    for (const action of unchanged) expect(windowReducer(state, action), action.type).toBe(state);

    const minimized = windowReducer(state, { type: "minimize", id: "files" });
    expect(windowReducer(minimized, { type: "minimize", id: "files" })).toBe(minimized);
    const closed = windowReducer(state, { type: "close", id: "files" });
    expect(windowReducer(closed, { type: "close", id: "files" })).toBe(closed);
    const hidden = windowReducer(state, { type: "show-desktop" });
    expect(windowReducer(hidden, { type: "show-desktop" })).toBe(hidden);
  });

  it("keeps the windows an action does not touch", () => {
    const state = run([
      { type: "open", id: "files" },
      { type: "open", id: "trash" },
    ]);
    const moved = windowReducer(state, { type: "move", id: "trash", x: 300, y: 90 });
    expect(moved).not.toBe(state);
    expect(moved[0]).toBe(state[0]);
    expect(moved[1]).toMatchObject({ x: 300, y: 90 });

    const focused = windowReducer(state, { type: "focus", id: "files" });
    expect(focused[0].z).toBeGreaterThan(focused[1].z);
    expect(focused[1]).toBe(state[1]);
  });

  it("opens a window inside a desktop smaller than its default bounds", () => {
    // Files' default bounds on a 1024 × 768 browser: the right edge was at 1130.
    const files = { x: 230, y: 70, width: 900, height: 620 };
    const [opened] = run(
      [{ type: "open", id: "files", area: { width: 1024, height: 768 } }],
      [closedWindow("files", files)],
    );
    // Clear of the rail (88) and the right margin (12), above the dock (90).
    expect(opened).toMatchObject({ x: 112, y: 58, width: 900, height: 620 });
    expect(opened.x + opened.width).toBeLessThanOrEqual(1024 - 12);
    expect(opened.y + opened.height).toBeLessThanOrEqual(768 - 90);
  });

  it("leaves a window that fits where it is", () => {
    const state = run([{ type: "open", id: "files" }]);
    expect(windowReducer(state, { type: "open", id: "files", area: { width: 1920, height: 1080 } })).toBe(state);
    expect(windowReducer(state, { type: "fit", area: { width: 1920, height: 1080 } })).toBe(state);
  });

  it("shrinks a window wider or taller than the desktop, down to the smallest size", () => {
    expect(fitBounds({ x: 214, y: 56, width: 1160, height: 700 }, { width: 1024, height: 600 })).toEqual({
      x: 88,
      y: 12,
      width: 1024 - 88 - 12,
      height: 600 - 12 - 90,
    });
    expect(fitBounds({ x: 214, y: 56, width: 1160, height: 700 }, { width: 500, height: 300 })).toMatchObject(
      MIN_WINDOW,
    );
  });

  it("moves open windows back in when the desktop gets smaller, and leaves closed ones", () => {
    const state = run([{ type: "open", id: "files" }]);
    const fitted = windowReducer(state, { type: "fit", area: { width: 1000, height: 700 } });
    expect(fitted[0]).toMatchObject({ x: 88, y: 12, width: 900, height: 598 });
    expect(fitted[1]).toBe(state[1]);
  });
});
