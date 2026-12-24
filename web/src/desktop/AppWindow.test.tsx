import { fireEvent, render, screen } from "@testing-library/react";
import { Suspense } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { lazyCode } from "../ui/lazyCode";
import { AppWindow } from "./AppWindow";
import { apps } from "./apps";
import styles from "./desktop.module.css";
import { closedWindow, type WindowModel } from "./windows";

const trash: WindowModel = { ...closedWindow("trash", apps.trash.bounds), open: true, z: 1 };
const setPointerCapture = Object.getOwnPropertyDescriptor(Element.prototype, "setPointerCapture");

describe("AppWindow", () => {
  beforeEach(() => {
    // A failing window logs what failed; jsdom captures no pointer.
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    Object.defineProperty(Element.prototype, "setPointerCapture", { configurable: true, value: vi.fn() });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    if (setPointerCapture) Object.defineProperty(Element.prototype, "setPointerCapture", setPointerCapture);
    else delete (Element.prototype as Partial<Element>).setPointerCapture;
  });

  it("asks for a reload when the window's code did not download", async () => {
    const Missing = lazyCode<object>(() =>
      Promise.reject(new TypeError("Failed to fetch dynamically imported module")),
    );
    render(
      <AppWindow model={trash} dispatch={vi.fn()}>
        <Suspense fallback={null}>
          <Missing />
        </Suspense>
      </AppWindow>,
    );
    expect(await screen.findByRole("heading", { name: "这个窗口没有加载出来" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "重新载入页面" })).toBeTruthy();
  });

  it("offers to reopen a window whose content failed", () => {
    function Broken(): never {
      throw new Error("broken");
    }
    render(
      <AppWindow model={trash} dispatch={vi.fn()}>
        <Broken />
      </AppWindow>,
    );
    expect(screen.getByRole("heading", { name: "这个窗口暂时无法显示" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "重新打开" })).toBeTruthy();
  });

  it("follows the pointer and tells the desktop where the window ended once released", () => {
    const dispatch = vi.fn();
    render(
      <AppWindow model={trash} dispatch={dispatch}>
        <p>内容</p>
      </AppWindow>,
    );
    const frame = screen.getByRole("dialog", { name: "回收站" });
    const titleBar = screen.getByText("回收站").parentElement!;

    fireEvent.pointerDown(titleBar, { button: 0, pointerId: 1, clientX: 400, clientY: 100 });
    expect(titleBar.setPointerCapture).toHaveBeenCalledWith(1);
    fireEvent.pointerMove(titleBar, { pointerId: 1, clientX: 440, clientY: 130 });
    expect(frame.style.left).toBe(`${trash.x + 40}px`);
    expect(frame.style.top).toBe(`${trash.y + 30}px`);
    expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "move" }));

    fireEvent.pointerUp(titleBar, { pointerId: 1, clientX: 440, clientY: 130 });
    fireEvent(titleBar, new PointerEvent("lostpointercapture", { pointerId: 1 }));
    expect(dispatch).toHaveBeenCalledWith({ type: "move", id: "trash", x: trash.x + 40, y: trash.y + 30 });
  });

  it("maximizes and restores on a double click of the title bar, not of its buttons", () => {
    const dispatch = vi.fn();
    render(
      <AppWindow model={trash} dispatch={dispatch}>
        <p>内容</p>
      </AppWindow>,
    );
    fireEvent.doubleClick(screen.getByText("回收站").parentElement!);
    expect(dispatch).toHaveBeenCalledWith({ type: "maximize", id: "trash" });

    dispatch.mockClear();
    fireEvent.doubleClick(screen.getByRole("button", { name: "最小化回收站" }));
    expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "maximize" }));
  });

  it("puts the window back when the browser cancels the press", () => {
    const dispatch = vi.fn();
    render(
      <AppWindow model={trash} dispatch={dispatch}>
        <p>内容</p>
      </AppWindow>,
    );
    const frame = screen.getByRole("dialog", { name: "回收站" });
    const titleBar = screen.getByText("回收站").parentElement!;

    fireEvent.pointerDown(titleBar, { button: 0, pointerId: 1, clientX: 400, clientY: 100 });
    fireEvent.pointerMove(titleBar, { pointerId: 1, clientX: 440, clientY: 130 });
    fireEvent.pointerCancel(titleBar, { pointerId: 1 });
    fireEvent(titleBar, new PointerEvent("lostpointercapture", { pointerId: 1 }));

    expect(frame.style.left).toBe(`${trash.x}px`);
    expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "move" }));
    // Later moves no longer reach the window.
    fireEvent.pointerMove(titleBar, { pointerId: 1, clientX: 500, clientY: 200 });
    expect(frame.style.left).toBe(`${trash.x}px`);
  });
  it("ignores another pointer, retains the owner's drag and rejects another press", () => {
    const dispatch = vi.fn();
    render(
      <AppWindow model={trash} dispatch={dispatch}>
        <p>内容</p>
      </AppWindow>,
    );
    const frame = screen.getByRole("dialog", { name: "回收站" });
    const title = screen.getByText("回收站").parentElement!;
    fireEvent.pointerDown(title, { button: 0, pointerId: 1, clientX: 400, clientY: 100 });
    fireEvent.pointerMove(title, { pointerId: 1, clientX: 440, clientY: 130 });
    fireEvent.pointerDown(title, { button: 0, pointerId: 2, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(title, { pointerId: 2, clientX: 500, clientY: 500 });
    fireEvent.pointerUp(title, { pointerId: 2 });
    fireEvent(title, new PointerEvent("lostpointercapture", { pointerId: 2 }));
    expect(frame.style.left).toBe(`${trash.x + 40}px`);
    expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "move" }));
    fireEvent.pointerMove(title, { pointerId: 1, clientX: 450, clientY: 140 });
    fireEvent.pointerUp(title, { pointerId: 1 });
    expect(dispatch.mock.calls.filter(([a]) => a.type === "move")).toEqual([
      [{ type: "move", id: "trash", x: trash.x + 50, y: trash.y + 40 }],
    ]);
  });

  it.each(["minimized", "maximized"] as const)(
    "cancels a held drag when %s and keeps original geometry on restore",
    (mode) => {
      const dispatch = vi.fn();
      const view = (model: WindowModel) => (
        <AppWindow model={model} dispatch={dispatch}>
          <p>内容</p>
        </AppWindow>
      );
      const { rerender } = render(view(trash));
      const frame = screen.getByRole("dialog", { name: "回收站" });
      const title = screen.getByText("回收站").parentElement!;
      fireEvent.pointerDown(title, { button: 0, pointerId: 1, clientX: 400, clientY: 100 });
      fireEvent.pointerMove(title, { pointerId: 1, clientX: 440, clientY: 130 });
      expect(frame.style.left).toBe(`${trash.x + 40}px`);
      rerender(view({ ...trash, [mode]: true }));
      rerender(view(trash));
      fireEvent.pointerMove(title, { pointerId: 1, clientX: 500, clientY: 200 });
      fireEvent.pointerUp(title, { pointerId: 1 });
      expect(frame.style.left).toBe(`${trash.x}px`);
      expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "move" }));
    },
  );

  it("does not start a title drag for a secondary button", () => {
    const dispatch = vi.fn();
    render(
      <AppWindow model={trash} dispatch={dispatch}>
        <p>内容</p>
      </AppWindow>,
    );
    const title = screen.getByText("回收站").parentElement!;
    fireEvent.pointerDown(title, { button: 2, pointerId: 7, clientX: 400, clientY: 100 });
    expect(title.setPointerCapture).not.toHaveBeenCalled();
    fireEvent.pointerMove(title, { pointerId: 7, clientX: 450, clientY: 150 });
    fireEvent.pointerUp(title, { pointerId: 7 });
    expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "move" }));
  });

  it("keeps resize exclusive, cancels on capture loss, and allows a fresh resize", () => {
    const dispatch = vi.fn();
    render(
      <AppWindow model={trash} dispatch={dispatch}>
        <p>内容</p>
      </AppWindow>,
    );
    const frame = screen.getByRole("dialog", { name: "回收站" });
    const handle = frame.querySelector<HTMLElement>(`.${styles.resizeHandle}`)!;
    const title = screen.getByText("回收站").parentElement!;
    fireEvent.pointerDown(handle, { button: 0, pointerId: 3, clientX: 200, clientY: 100 });
    fireEvent.pointerMove(handle, { pointerId: 3, clientX: 240, clientY: 130 });
    expect(frame.style.width).toBe(`${trash.width + 40}px`);
    fireEvent.pointerDown(title, { button: 0, pointerId: 4, clientX: 400, clientY: 100 });
    fireEvent.pointerMove(title, { pointerId: 4, clientX: 450, clientY: 150 });
    expect(frame.style.left).toBe(`${trash.x}px`);
    fireEvent(handle, new PointerEvent("lostpointercapture", { pointerId: 3 }));
    expect(frame.style.width).toBe(`${trash.width}px`);
    fireEvent.pointerUp(handle, { pointerId: 3 });
    expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "resize" }));
    fireEvent.pointerDown(handle, { button: 0, pointerId: 5, clientX: 200, clientY: 100 });
    fireEvent.pointerMove(handle, { pointerId: 5, clientX: 260, clientY: 150 });
    fireEvent.pointerUp(handle, { pointerId: 5 });
    expect(dispatch.mock.calls.filter(([a]) => a.type === "resize")).toEqual([
      [{ type: "resize", id: "trash", width: trash.width + 60, height: trash.height + 50 }],
    ]);
  });
});
