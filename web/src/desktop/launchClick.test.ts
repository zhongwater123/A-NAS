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
    ignoreRestOfClicks({ detail: 1 });
    const events = doubleClickRest(control);
    expect(pressed).not.toHaveBeenCalled();
    // Without its default, the second press selects no text and moves no focus.
    expect(events.every((event) => event.defaultPrevented)).toBe(true);
    // A triple click is still the same gesture.
    press(control, "click", 3);
    expect(pressed).not.toHaveBeenCalled();
  });

  it("lets the next separate click through", () => {
    ignoreRestOfClicks({ detail: 1 });
    expect(press(control, "mousedown", 1).defaultPrevented).toBe(false);
    press(control, "click", 1);
    expect(pressed).toHaveBeenCalledTimes(2);
    // The guard ended with that press: a double click from here on is the window's own.
    doubleClickRest(control);
    expect(pressed).toHaveBeenCalledTimes(6);
  });

  it("ends when a key is pressed", () => {
    ignoreRestOfClicks({ detail: 1 });
    document.body.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Tab" }));
    doubleClickRest(control);
    expect(pressed).toHaveBeenCalledTimes(4);
  });

  it("ignores nothing after an app opened from the keyboard or with a tap", () => {
    ignoreRestOfClicks({ detail: 0 });
    doubleClickRest(control);
    expect(pressed).toHaveBeenCalledTimes(4);
    recordPointer("touch");
    ignoreRestOfClicks({ detail: 1 });
    doubleClickRest(control);
    expect(pressed).toHaveBeenCalledTimes(8);
  });
});
