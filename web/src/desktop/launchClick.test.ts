import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";

import { recordPointer } from "../lib/touch";
import { ignoreRestOfClicks } from "./launchClick";

// A press of a multi-click, numbered as the browser numbers it.
const press = (target: Element, type: string, detail: number) => {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, detail });
  target.dispatchEvent(event);
  return event;
};
const doubleClickRest = (target: Element) =>
  ["mousedown", "mouseup", "click", "dblclick"].map((type) => press(target, type, 2));

// The click that opened an app, where the pointer was.
const opened = { detail: 1, clientX: 200, clientY: 100 };

let control: HTMLButtonElement;
let pressed: Mock<(event: Event) => void>;
beforeEach(() => {
  control = document.createElement("button");
  pressed = vi.fn<(event: Event) => void>();
  for (const type of ["mousedown", "mouseup", "click", "dblclick"]) control.addEventListener(type, pressed);
  document.body.append(control);
});
afterEach(() => {
  // A fresh press ends any guard a test left behind.
  press(document.body, "mousedown", 1);
  control.remove();
  recordPointer("");
});

describe("ignoreRestOfClicks", () => {
  it("keeps the second press of a double click that opened an app from the window it opened", () => {
    ignoreRestOfClicks(opened);
    const events = doubleClickRest(control);
    expect(pressed).not.toHaveBeenCalled();
    // Without its default, the second press selects no text and moves no focus.
    expect(events.every((event) => event.defaultPrevented)).toBe(true);
    // A triple click is still the same gesture.
    press(control, "click", 3);
    expect(pressed).not.toHaveBeenCalled();
  });

  it("keeps the second press from a control that acts on pointer events, for a double click's time", () => {
    vi.useFakeTimers();
    try {
      const slider = vi.fn<(event: Event) => void>();
      for (const type of ["pointerdown", "pointerup"]) control.addEventListener(type, slider);
      const pointer = (type: string, at = { clientX: 202, clientY: 99 }, pointerType = "mouse") =>
        control.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType, ...at }));
      ignoreRestOfClicks(opened);
      pointer("pointerdown");
      press(control, "mousedown", 2);
      pointer("pointerup");
      expect(slider).not.toHaveBeenCalled();
      // A pen or a finger is never the second press of a mouse's double click.
      pointer("pointerdown", undefined, "pen");
      expect(slider).toHaveBeenCalledOnce();
      // Nor is a press farther away, such as on the new window's title.
      pointer("pointerdown", { clientX: 500, clientY: 100 });
      expect(slider).toHaveBeenCalledTimes(2);
      // A drag that started there keeps its release, even one ending near the icon.
      pointer("pointerup");
      expect(slider).toHaveBeenCalledTimes(3);
      // A second press held past a double click's time still loses its release.
      pointer("pointerdown");
      vi.advanceTimersByTime(800);
      pointer("pointerup", { clientX: 260, clientY: 140 });
      expect(slider).toHaveBeenCalledTimes(3);
      // Past a double click's time a press reaches the control again.
      pointer("pointerdown");
      pointer("pointerup");
      expect(slider).toHaveBeenCalledTimes(5);
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets the next separate click through", () => {
    ignoreRestOfClicks(opened);
    expect(press(control, "mousedown", 1).defaultPrevented).toBe(false);
    press(control, "click", 1);
    expect(pressed).toHaveBeenCalledTimes(2);
    // The guard ended with that press: a double click from here on is the window's own.
    doubleClickRest(control);
    expect(pressed).toHaveBeenCalledTimes(6);
  });

  it("works in a browser without AbortSignal.any, as Safari before 17.4", () => {
    const any = Object.getOwnPropertyDescriptor(AbortSignal, "any")!;
    Object.defineProperty(AbortSignal, "any", { ...any, value: undefined });
    try {
      ignoreRestOfClicks(opened);
      doubleClickRest(control);
      expect(pressed).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(AbortSignal, "any", any);
    }
  });

  it("lets presses near an icon through once another icon's click took its place", () => {
    const slider = vi.fn<(event: Event) => void>();
    control.addEventListener("pointerdown", slider);
    ignoreRestOfClicks(opened);
    ignoreRestOfClicks({ detail: 1, clientX: 600, clientY: 400 });
    const pointer = (at: { clientX: number; clientY: number }) =>
      control.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse", ...at }));
    pointer({ clientX: 200, clientY: 100 });
    expect(slider).toHaveBeenCalledOnce();
    pointer({ clientX: 600, clientY: 400 });
    expect(slider).toHaveBeenCalledOnce();
  });

  it("ends when a key is pressed", () => {
    ignoreRestOfClicks(opened);
    document.body.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Tab" }));
    doubleClickRest(control);
    expect(pressed).toHaveBeenCalledTimes(4);
  });

  it("ignores nothing after an app opened from the keyboard or with a tap", () => {
    ignoreRestOfClicks({ ...opened, detail: 0 });
    doubleClickRest(control);
    expect(pressed).toHaveBeenCalledTimes(4);
    recordPointer("touch");
    ignoreRestOfClicks(opened);
    doubleClickRest(control);
    expect(pressed).toHaveBeenCalledTimes(8);
  });
});
