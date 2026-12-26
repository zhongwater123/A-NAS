import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { DesktopGrid } from "./DesktopGrid";
import { desktopOrderStorageKey } from "./useDesktopOrder";

const apps = ["Alpha", "Beta", "Gamma"].map((label) => ({
  id: label.toLowerCase(),
  label,
  ariaLabel: label,
  tone: "",
  icon: null,
}));

const animate = vi.fn();
const originalAnimate = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "animate");

beforeEach(() => {
  localStorage.clear();
  animate.mockClear();
  Object.defineProperty(HTMLElement.prototype, "animate", { configurable: true, value: animate });
  vi.spyOn(HTMLElement.prototype, "offsetLeft", "get").mockImplementation(function (this: HTMLElement) {
    return this.parentElement ? Array.from(this.parentElement.children).indexOf(this) * 100 : 0;
  });
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(100);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(100);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (originalAnimate) Object.defineProperty(HTMLElement.prototype, "animate", originalAnimate);
  else Reflect.deleteProperty(HTMLElement.prototype, "animate");
  localStorage.clear();
});

function grid() {
  return within(screen.getByRole("region", { name: "桌面应用" }));
}

function names() {
  return grid()
    .getAllByRole("button")
    .map((button) => button.getAttribute("aria-label"));
}

function setMotion(reduce: boolean) {
  vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => ({
      matches: reduce && query === "(prefers-reduced-motion: reduce)",
      media: query,
    })),
  );
}

it.each([true, false])("reorders with motion preference reduce=%s", (reduce) => {
  setMotion(reduce);
  render(<DesktopGrid apps={apps} phone={false} />);
  const alpha = grid().getByRole("button", { name: "Alpha" });
  alpha.focus();
  fireEvent.keyDown(alpha, { altKey: true, key: "ArrowRight" });
  expect(names()).toEqual(["Beta", "Alpha", "Gamma"]);
  expect(document.activeElement).toBe(alpha);
  expect(JSON.parse(localStorage.getItem(desktopOrderStorageKey)!)).toEqual(["beta", "alpha", "gamma"]);
  if (reduce) expect(animate).not.toHaveBeenCalled();
  else expect(animate).toHaveBeenCalled();
});

it.each(["cancel", "commit"])("keeps keyboard reorder out of an active pointer gesture: %s", (finish) => {
  setMotion(true);
  render(<DesktopGrid apps={apps} phone={false} />);
  const persist = vi.spyOn(Storage.prototype, "setItem");
  const gamma = grid().getByRole("button", { name: "Gamma" });
  fireEvent.pointerDown(gamma, { button: 0, pointerType: "mouse", pointerId: 1, clientX: 250, clientY: 50 });
  fireEvent.pointerMove(window, { pointerId: 1, clientX: 50, clientY: 50 });
  expect(names()).toEqual(["Gamma", "Alpha", "Beta"]);
  fireEvent.keyDown(grid().getByRole("button", { name: "Alpha" }), { altKey: true, key: "ArrowRight" });
  expect(names()).toEqual(["Gamma", "Alpha", "Beta"]);
  expect(localStorage.getItem(desktopOrderStorageKey)).toBeNull();
  if (finish === "cancel") {
    fireEvent.pointerCancel(window, { pointerId: 1 });
    expect(names()).toEqual(["Alpha", "Beta", "Gamma"]);
    expect(localStorage.getItem(desktopOrderStorageKey)).toBeNull();
    expect(persist).not.toHaveBeenCalled();
  } else {
    fireEvent.pointerUp(window, { pointerId: 1 });
    expect(names()).toEqual(["Gamma", "Alpha", "Beta"]);
    expect(JSON.parse(localStorage.getItem(desktopOrderStorageKey)!)).toEqual(["gamma", "alpha", "beta"]);
    expect(persist).toHaveBeenCalledTimes(1);
  }
});
