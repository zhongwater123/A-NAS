import { afterEach, describe, expect, it } from "vitest";

import { toastPlaceInView } from "./useWindowShown";

// frame adds an app window at a place and level, as the desktop does.
const frame = (id: string, zIndex: number, [x, y, width, height]: number[]) => {
  const element = document.createElement("section");
  element.dataset.windowId = id;
  element.style.zIndex = String(zIndex);
  element.getBoundingClientRect = () => new DOMRect(x, y, width, height);
  document.body.append(element);
  return element;
};
// stackIn adds the empty stack of toasts at the middle of a window's bottom.
const stackIn = (window: HTMLElement) => {
  const stack = document.createElement("div");
  stack.getBoundingClientRect = () => {
    const { left, width, bottom } = window.getBoundingClientRect();
    return new DOMRect(left + width / 2, bottom - 60, 0, 0);
  };
  window.append(stack);
  return stack;
};

afterEach(() => document.body.replaceChildren());

// jsdom's page is 1024 × 768.
describe("toastPlaceInView", () => {
  it("sees a window in front, and one on its own page without a window", () => {
    const photos = frame("photos", 5, [100, 50, 800, 600]);
    frame("files", 4, [0, 0, 1024, 768]);
    expect(toastPlaceInView(stackIn(photos))).toBe(true);
    expect(toastPlaceInView(document.createElement("div"))).toBe(true);
  });

  it("does not see one in a minimized window", () => {
    const photos = frame("photos", 5, [100, 50, 800, 600]);
    photos.hidden = true;
    expect(toastPlaceInView(stackIn(photos))).toBe(false);
  });

  it("does not see one under another window, such as any window on a phone", () => {
    const photos = frame("photos", 4, [0, 0, 375, 680]);
    const stack = stackIn(photos);
    expect(toastPlaceInView(stack)).toBe(true);
    const files = frame("files", 5, [0, 0, 375, 680]);
    expect(toastPlaceInView(stack)).toBe(false);
    files.hidden = true;
    expect(toastPlaceInView(stack)).toBe(true);
  });

  it("sees one beside or below the window in front", () => {
    const stack = stackIn(frame("photos", 4, [0, 0, 500, 700]));
    const files = frame("files", 5, [500, 0, 500, 700]);
    expect(toastPlaceInView(stack)).toBe(true);
    files.getBoundingClientRect = () => new DOMRect(0, 0, 500, 500);
    expect(toastPlaceInView(stack)).toBe(true);
    files.getBoundingClientRect = () => new DOMRect(300, 0, 500, 700);
    expect(toastPlaceInView(stack)).toBe(false);
  });

  it("does not see one pushed off the screen with its window", () => {
    expect(toastPlaceInView(stackIn(frame("photos", 4, [-600, 0, 800, 600])))).toBe(false);
    expect(toastPlaceInView(stackIn(frame("photos", 4, [700, 0, 800, 600])))).toBe(false);
    expect(toastPlaceInView(stackIn(frame("photos", 4, [100, 400, 800, 600])))).toBe(false);
  });
});
