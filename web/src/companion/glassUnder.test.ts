import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { GLASS, markWindowsUnder, UNDER_COMPANION, useGlassUnderCompanion } from "./glassUnder";

/** An element laid out at the given box: jsdom lays nothing out. */
function placed(element: HTMLElement, left: number, top: number, width: number, height: number): HTMLElement {
  element.getBoundingClientRect = () => new DOMRect(left, top, width, height);
  return element;
}

function appWindow(id: string, left: number, top: number, width: number, height: number): HTMLElement {
  const element = document.createElement("section");
  element.setAttribute("data-window-id", id);
  document.body.append(placed(element, left, top, width, height));
  return element;
}

/** The companion: dsh-pet's root, and in it the stage that holds the video, at the given box. */
function companion(left: number, top: number): { root: HTMLElement; stage: HTMLElement } {
  const root = placed(document.createElement("div"), 0, 0, 0, 0);
  root.className = "dsh-pet-root";
  const stage = placed(document.createElement("div"), left, top, 240, 135);
  stage.className = "dsh-pet-stage";
  root.append(stage);
  document.body.append(root);
  return { root, stage };
}

/** Lets the page hand its changes to the observer, and the frame they asked for run. */
const frame = async () => {
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
};

afterEach(() => {
  document.body.replaceChildren();
});

describe("the surfaces the companion covers", () => {
  it("marks only the windows its box overlaps, and clears the mark once it no longer does", () => {
    const settings = appWindow("settings", 240, 56, 1020, 700);
    const files = appWindow("files", 700, 300, 520, 330);
    const minimized = appWindow("music", 0, 0, 0, 0);
    // The companion's 240×135 box beside the settings window, 63 pixels of it over the window's left edge.
    markWindowsUnder(new DOMRect(63, 340, 240, 135), [settings, files, minimized]);
    expect(settings.hasAttribute(UNDER_COMPANION)).toBe(true);
    expect(files.hasAttribute(UNDER_COMPANION)).toBe(false);
    expect(minimized.hasAttribute(UNDER_COMPANION)).toBe(false);
    // Just touching is not covering.
    markWindowsUnder(new DOMRect(0, 340, 240, 135), [settings]);
    expect(settings.hasAttribute(UNDER_COMPANION)).toBe(false);
  });

  it("covers nothing with a box of no size, wherever its corner lies", () => {
    const settings = appWindow("settings", 240, 56, 1020, 700);
    markWindowsUnder(new DOMRect(400, 300, 0, 0), [settings]);
    expect(settings.hasAttribute(UNDER_COMPANION)).toBe(false);
  });

  it("follows the companion while it is shown, and leaves no mark behind once it is not", async () => {
    const settings = appWindow("settings", 240, 56, 1020, 700);
    const { root, stage } = companion(63, 340);
    const { rerender, unmount } = renderHook(({ shown }) => useGlassUnderCompanion(shown), {
      initialProps: { shown: true },
    });
    expect(settings.hasAttribute(UNDER_COMPANION)).toBe(true);
    // She walks off the window: her root's style changes.
    placed(stage, 0, 340, 240, 135);
    root.style.left = "0px";
    await act(frame);
    expect(settings.hasAttribute(UNDER_COMPANION)).toBe(false);
    placed(stage, 63, 340, 240, 135);
    root.style.left = "63px";
    await act(frame);
    expect(settings.hasAttribute(UNDER_COMPANION)).toBe(true);
    // Hidden on this device, then shown again.
    rerender({ shown: false });
    expect(settings.hasAttribute(UNDER_COMPANION)).toBe(false);
    rerender({ shown: true });
    expect(settings.hasAttribute(UNDER_COMPANION)).toBe(true);
    unmount();
    expect(settings.hasAttribute(UNDER_COMPANION)).toBe(false);
  });

  it("measures the video's stage, which hangs below her root by the padding under her feet", () => {
    // Her feet 6 px above the title bar; the stage, moved down 11 px, covers its top 5 px.
    const settings = appWindow("settings", 240, 300, 1020, 400);
    const { root } = companion(200, 170);
    placed(root, 200, 159, 240, 135);
    renderHook(() => useGlassUnderCompanion(true));
    expect(settings.hasAttribute(UNDER_COMPANION)).toBe(true);
  });

  it("looks again once a window's opening animation ends at its full size", async () => {
    companion(120, 340);
    // Opening, the window starts a little smaller: 10 px short of her box.
    const settings = appWindow("settings", 370, 56, 1000, 700);
    renderHook(() => useGlassUnderCompanion(true));
    expect(settings.hasAttribute(UNDER_COMPANION)).toBe(false);
    // At its size it reaches under her; the animation's end changes nothing on the page.
    placed(settings, 340, 56, 1020, 700);
    settings.dispatchEvent(new Event("animationend", { bubbles: true }));
    await act(frame);
    expect(settings.hasAttribute(UNDER_COMPANION)).toBe(true);
  });

  it("does not measure anything for what changes inside a window, a progress bar or a reply streaming in", async () => {
    const settings = appWindow("settings", 240, 56, 1020, 700);
    const bar = document.createElement("div");
    settings.append(bar);
    companion(63, 340);
    renderHook(() => useGlassUnderCompanion(true));
    const measure = vi.spyOn(settings, "getBoundingClientRect");
    for (let step = 0; step < 5; step++) {
      bar.style.width = `${step * 10}%`;
      bar.className = `step-${step}`;
      settings.append(document.createElement("p"));
      bar.dispatchEvent(new Event("transitionend", { bubbles: true }));
      await act(frame);
    }
    expect(measure).not.toHaveBeenCalled();
    // The window itself moving is looked at, once for the changes of a frame.
    settings.style.left = "250px";
    settings.style.top = "60px";
    settings.className = "moved";
    await act(frame);
    expect(measure).toHaveBeenCalledTimes(1);
  });

  it("marks the status bar under her once it reaches her, and the transfers that drop from it as they come", async () => {
    // At the top right, under the status bar's right end.
    companion(1060, 10);
    const bar = document.createElement("header");
    bar.setAttribute(GLASS, "");
    document.body.append(placed(bar, 1310, 8, 48, 36));
    renderHook(() => useGlassUnderCompanion(true));
    expect(bar.hasAttribute(UNDER_COMPANION)).toBe(false);
    // Wider by a change on the bar itself, it reaches under her.
    placed(bar, 1000, 8, 358, 36);
    bar.className = "wide";
    await act(frame);
    expect(bar.hasAttribute(UNDER_COMPANION)).toBe(true);
    // A transfer's popover drops from the bar: in it, and blurred on its own.
    const pop = placed(document.createElement("div"), 1080, 48, 260, 120);
    pop.setAttribute(GLASS, "");
    bar.append(pop);
    await act(frame);
    expect(pop.hasAttribute(UNDER_COMPANION)).toBe(true);
    pop.remove();
    placed(bar, 1310, 8, 48, 36);
    bar.className = "";
    await act(frame);
    expect(bar.hasAttribute(UNDER_COMPANION)).toBe(false);
  });
});
