import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useReducer } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { deferred } from "../test/deferred";
import { AppWindow } from "./AppWindow";
import { apps } from "./apps";
import { Dock } from "./Dock";
import { snapshotWindow } from "./windowSnapshot";
import { closedWindow, windowReducer } from "./windows";

const { domToPng } = vi.hoisted(() => ({ domToPng: vi.fn<(root: Element) => Promise<string>>() }));
vi.mock("modern-screenshot", () => ({ domToPng }));

const emptyMask = { display: "", opacity: "", animation: "", pointerEvents: "", inert: false };
const snapshotMask = { display: "flex", opacity: "0", animation: "none", pointerEvents: "none", inert: true };
const thumbnail = "data:image/png;base64,c3ludGhldGlj";
const box = { width: 224, height: 146 };

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  if (!globalThis.CSS?.escape) vi.stubGlobal("CSS", { ...globalThis.CSS, escape: (literal: string) => literal });
  domToPng.mockReset();
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return this.hasAttribute("data-window-id") ? new DOMRect(0, 0, 500, 400) : new DOMRect();
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function DesktopFrame({ withSettings = false }: { withSettings?: boolean }) {
  const [frames, dispatch] = useReducer(windowReducer, [
    { ...closedWindow("trash", apps.trash.bounds), open: true, z: 1, minimized: true },
    { ...closedWindow("settings", apps.settings.bounds), open: withSettings, z: 2, minimized: true },
  ]);
  const open = frames.filter((frame) => frame.open);
  const focused = open.filter((frame) => !frame.minimized).toSorted((a, b) => b.z - a.z)[0];
  return (
    <>
      <button type="button" onClick={() => dispatch({ type: "open", id: "trash" })}>
        合成启动回收站
      </button>
      {open.map((frame) => (
        <AppWindow key={frame.id} model={frame} dispatch={dispatch}>
          <button type="button">合成窗口操作</button>
        </AppWindow>
      ))}
      <Dock
        entries={open.map(({ id, minimized, opened }) => ({
          id,
          opened,
          title: apps[id].title,
          icon: apps[id].icon,
          tone: id,
          minimized,
        }))}
        focusedID={focused?.id}
        onOpen={(id) => dispatch({ type: "open", id: id as "trash" | "settings" })}
        onMinimize={(id) => dispatch({ type: "minimize", id: id as "trash" | "settings" })}
        onClose={(id) => dispatch({ type: "close", id: id as "trash" | "settings" })}
      />
    </>
  );
}

const shelf = () => within(screen.getByRole("navigation", { name: "已打开窗口" }));
const control = (name: string) => shelf().getByRole("button", { name });
const frameFor = (id: "trash" | "settings") => document.querySelector<HTMLElement>(`[data-window-id="${id}"]`)!;
const mask = (frame: HTMLElement) => ({
  display: frame.style.display,
  opacity: frame.style.opacity,
  animation: frame.style.animation,
  pointerEvents: frame.style.pointerEvents,
  inert: Boolean(frame.inert),
});

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

async function hoverRestore(name: string) {
  fireEvent.pointerEnter(control(`恢复${name}`), { pointerType: "mouse" });
  await advance(125);
}

it.each(["completed", "icon", "preview"] as const)(
  "makes the restored window visible and interactive using %s",
  async (route) => {
    const drawing = deferred<string>();
    domToPng.mockReturnValue(drawing.promise);
    render(<DesktopFrame />);
    const frame = frameFor("trash");
    expect(frame.hidden).toBe(true);
    await hoverRestore("回收站");
    await waitFor(() => expect(domToPng).toHaveBeenCalledTimes(1));
    expect(domToPng.mock.calls[0][0]).toBe(frame);
    expect(mask(frame)).toEqual(snapshotMask);
    try {
      if (route === "completed") await act(async () => drawing.resolve(thumbnail));
      if (route === "preview") {
        await advance(350);
        fireEvent.click(screen.getByRole("button", { name: "显示回收站窗口" }));
      } else {
        fireEvent.click(control("恢复回收站"));
      }
      expect(frame.hidden).toBe(false);
      expect(control("最小化回收站")).toHaveAttribute("aria-current", "true");
      expect(mask(frame)).toEqual(emptyMask);
      expect(frame).toBeVisible();
      expect(within(frame).getByRole("button", { name: "合成窗口操作" })).toBeVisible();
      expect(domToPng).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => drawing.resolve(thumbnail));
    }
    expect(mask(frame)).toEqual(emptyMask);
  },
);

it.each(["restored and minimized again", "minimized"] as const)(
  "drops what was drawn of a window %s before the drawing ended",
  async (route) => {
    const drawing = deferred<string>();
    domToPng.mockReturnValue(drawing.promise);
    render(<DesktopFrame />);
    if (route === "minimized") fireEvent.click(control("恢复回收站"));
    const drawn = snapshotWindow("trash", box);
    await waitFor(() => expect(domToPng).toHaveBeenCalledTimes(1));
    if (route === "restored and minimized again") fireEvent.click(control("恢复回收站"));
    fireEvent.click(control("最小化回收站"));
    expect(frameFor("trash").hidden).toBe(true);
    drawing.resolve(thumbnail);
    await expect(drawn).resolves.toBeUndefined();
  },
);

it.each(["resolve", "reject"] as const)(
  "does not clear a newer reveal or a different window when the first drawing later %ss",
  async (settle) => {
    const old = deferred<string>();
    const next = deferred<string>();
    const settings = deferred<string>();
    domToPng.mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise).mockReturnValueOnce(settings.promise);
    render(<DesktopFrame withSettings />);
    const trash = frameFor("trash");
    const other = frameFor("settings");
    await hoverRestore("回收站");
    await waitFor(() => expect(domToPng).toHaveBeenCalledTimes(1));
    expect(mask(trash)).toEqual(snapshotMask);
    expect(mask(other)).toEqual(emptyMask);
    try {
      fireEvent.click(control("恢复回收站"));
      expect(mask(trash)).toEqual(emptyMask);
      fireEvent.click(control("最小化回收站"));
      expect(trash.hidden).toBe(true);
      expect(mask(trash)).toEqual(emptyMask);

      // The Dock already shares a pending promise for one id. Exercise the
      // lower-level reveal owner separately to cover two draws of one node.
      const refreshed = snapshotWindow("trash", box);
      await waitFor(() => expect(domToPng).toHaveBeenCalledTimes(2));
      await hoverRestore("设置");
      await waitFor(() => expect(domToPng).toHaveBeenCalledTimes(3));
      expect(domToPng.mock.calls.map(([node]) => node)).toEqual([trash, trash, other]);
      expect(mask(trash)).toEqual(snapshotMask);
      expect(mask(other)).toEqual(snapshotMask);

      await act(async () => {
        if (settle === "resolve") old.resolve(thumbnail);
        else old.reject(new Error("Synthetic renderer failed"));
      });
      expect(mask(trash)).toEqual(snapshotMask);
      expect(mask(other)).toEqual(snapshotMask);
      expect(trash.hidden && other.hidden).toBe(true);

      await act(async () => next.resolve(thumbnail));
      await expect(refreshed).resolves.toBe(thumbnail);
      expect(mask(trash)).toEqual(emptyMask);
      expect(mask(other)).toEqual(snapshotMask);
    } finally {
      await act(async () => {
        old.resolve(thumbnail);
        next.resolve(thumbnail);
        settings.resolve(thumbnail);
      });
    }
    expect(mask(other)).toEqual(emptyMask);
  },
);

it("shows only the new result after closing and quickly reopening the same app", async () => {
  const old = deferred<string>();
  const next = deferred<string>();
  const oldImage = "data:image/png;base64,b2xk";
  const newImage = "data:image/png;base64,bmV3";
  const preview = () => within(screen.getByRole("group", { name: "回收站窗口预览" }));
  const image = () => preview().getByRole("button", { name: "显示回收站窗口" }).querySelector("img");
  domToPng.mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise);
  render(<DesktopFrame />);
  const closed = frameFor("trash");
  await hoverRestore("回收站");
  await advance(350);
  expect(mask(closed)).toEqual(snapshotMask);
  expect(image()).toBeNull();
  try {
    fireEvent.click(preview().getByRole("button", { name: "关闭回收站" }));
    expect(closed.isConnected).toBe(false);
    expect(mask(closed)).toEqual(emptyMask);
    fireEvent.click(screen.getByRole("button", { name: "合成启动回收站" }));
    const reopened = frameFor("trash");
    expect(reopened).not.toBe(closed);
    expect(reopened.hidden).toBe(false);
    expect(mask(reopened)).toEqual(emptyMask);
    fireEvent.click(control("最小化回收站"));
    fireEvent.pointerLeave(control("恢复回收站"), { pointerType: "mouse" });
    await hoverRestore("回收站");
    await advance(350);
    await waitFor(() => expect(domToPng).toHaveBeenCalledTimes(2));
    expect(domToPng.mock.calls.map(([node]) => node)).toEqual([closed, reopened]);
    expect(image()).toBeNull();
    await act(async () => old.resolve(oldImage));
    expect(mask(reopened)).toEqual(snapshotMask);
    expect(image()).toBeNull();
    await act(async () => next.resolve(newImage));
    expect(image()).toHaveAttribute("src", newImage);
    expect(mask(reopened)).toEqual(emptyMask);
    expect(reopened.hidden).toBe(true);
  } finally {
    await act(async () => {
      old.resolve(oldImage);
      next.resolve(newImage);
    });
  }
});

it("keeps the existing open sequence stable until the next actual open", () => {
  const initial = [closedWindow("trash", apps.trash.bounds), closedWindow("settings", apps.settings.bounds)];
  const open = windowReducer(initial, { type: "open", id: "trash" });
  const minimized = windowReducer(open, { type: "minimize", id: "trash" });
  const restored = windowReducer(minimized, { type: "open", id: "trash" });
  const closed = windowReducer(restored, { type: "close", id: "trash" });
  const reopened = windowReducer(closed, { type: "open", id: "trash" });
  expect(minimized[0].opened).toBe(open[0].opened);
  expect(restored[0].opened).toBe(open[0].opened);
  expect(closed[0].opened).toBe(open[0].opened);
  expect(reopened[0].opened).toBe(open[0].opened + 1);
});

it("keeps a minimized window hidden when its drawing fails, then restores it normally", async () => {
  const drawing = deferred<string>();
  domToPng.mockReturnValue(drawing.promise);
  render(<DesktopFrame />);
  const frame = frameFor("trash");
  await hoverRestore("回收站");
  await waitFor(() => expect(domToPng).toHaveBeenCalledTimes(1));
  expect(mask(frame)).toEqual(snapshotMask);
  await act(async () => drawing.reject(new Error("Synthetic drawing failure")));
  expect(frame.hidden).toBe(true);
  expect(mask(frame)).toEqual(emptyMask);
  fireEvent.click(control("恢复回收站"));
  expect(frame).toBeVisible();
});
