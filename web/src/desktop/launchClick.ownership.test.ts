import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { recordPointer } from "../lib/touch";
import { ignoreRestOfClicks } from "./launchClick";

describe("desktop multi-click pointer ownership", () => {
  let control: HTMLButtonElement;
  let delivered: string[];

  beforeEach(() => {
    vi.useFakeTimers();
    recordPointer("mouse");
    control = document.createElement("button");
    delivered = [];
    document.body.append(control);
    for (const type of ["pointerdown", "pointerup", "pointercancel"])
      control.addEventListener(type, (event) => {
        const pointer = event as PointerEvent;
        delivered.push(`${type}:${pointer.pointerId}`);
      });
  });
  afterEach(() => {
    window.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Tab" }));
    control.remove();
    recordPointer("");
    vi.useRealTimers();
  });

  const start = () => ignoreRestOfClicks({ detail: 1, clientX: 200, clientY: 100 });
  const emit = (type: string, pointerId: number, pointerType = "mouse", clientX = 202) =>
    control.dispatchEvent(
      new PointerEvent(type, { bubbles: true, cancelable: true, pointerType, pointerId, clientX, clientY: 100 }),
    );

  it("retires a canceled suppressed press so the next held press receives its own release", () => {
    start();
    emit("pointerdown", 7);
    emit("pointercancel", 7);
    expect(delivered).toEqual([]);
    vi.advanceTimersByTime(600);
    emit("pointerdown", 7);
    emit("pointerup", 7);
    expect(delivered).toEqual(["pointerdown:7", "pointerup:7"]);
  });

  it("allows a separate pen gesture without releasing the suppressed mouse press", () => {
    start();
    emit("pointerdown", 7);
    emit("pointerdown", 8, "pen");
    emit("pointerup", 8, "pen");
    vi.advanceTimersByTime(600);
    emit("pointerup", 7, "mouse", 350);
    expect(delivered).toEqual(["pointerdown:8", "pointerup:8"]);
    emit("pointerdown", 7);
    emit("pointerup", 7);
    expect(delivered).toEqual(["pointerdown:8", "pointerup:8", "pointerdown:7", "pointerup:7"]);
  });
});
