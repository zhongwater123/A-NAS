import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { deferred } from "../test/deferred";
import { WindowDock } from "./WindowDock";

const entry = { id: "settings", title: "设置", minimized: true, opened: 1, icon: () => null, tone: "settings" };

afterEach(() => {
  vi.doUnmock("./Dock");
  vi.restoreAllMocks();
});

it("loads previews on first open, keeping the focused restore control until blur", async () => {
  const gate = deferred();
  const load = vi.fn(async () => {
    await gate.promise;
    return { Dock: () => <nav aria-label="已加载预览" /> };
  });
  vi.doMock("./Dock", load);
  const props = { onOpen: vi.fn(), onMinimize: vi.fn(), onClose: vi.fn() };
  const view = render(<WindowDock {...props} entries={[]} />);
  await act(async () => vi.dynamicImportSettled());
  expect(load).not.toHaveBeenCalled();
  view.rerender(<WindowDock {...props} entries={[entry]} />);
  const restore = screen.getByRole("button", { name: "恢复设置" });
  act(() => restore.focus());
  await act(async () => {
    gate.resolve();
    await vi.dynamicImportSettled();
  });
  expect(load).toHaveBeenCalledOnce();
  expect(restore).toHaveFocus();
  fireEvent.click(restore);
  expect(props.onOpen).toHaveBeenCalledWith("settings");
  act(() => restore.blur());
  expect(screen.getByLabelText("已加载预览")).toBeInTheDocument();
  view.rerender(<WindowDock {...props} entries={[]} />);
  expect(screen.getByLabelText("已加载预览")).toBeInTheDocument();
});

it("keeps minimize and restore available when the preview chunk fails", async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.doMock("./Dock", () => {
    throw new Error("offline");
  });
  const props = { onOpen: vi.fn(), onMinimize: vi.fn(), onClose: vi.fn() };
  const view = render(<WindowDock {...props} entries={[{ ...entry, minimized: false }]} focusedID="settings" />);
  await act(async () => vi.dynamicImportSettled());
  fireEvent.click(screen.getByRole("button", { name: "最小化设置" }));
  expect(props.onMinimize).toHaveBeenCalledWith("settings");
  view.rerender(<WindowDock {...props} entries={[entry]} />);
  fireEvent.click(screen.getByRole("button", { name: "恢复设置" }));
  expect(props.onOpen).toHaveBeenCalledWith("settings");
});

it("swaps the loaded previews in only after the first icons have finished sliding in", async () => {
  const entered = deferred();
  const animations = vi.fn(() => [{ finished: entered.promise }]);
  Object.defineProperty(HTMLElement.prototype, "getAnimations", { configurable: true, value: animations });
  try {
    vi.doMock("./Dock", () => ({ Dock: () => <nav aria-label="已加载预览" /> }));
    const props = { onOpen: vi.fn(), onMinimize: vi.fn(), onClose: vi.fn() };
    render(<WindowDock {...props} entries={[entry]} />);
    await waitFor(() => expect(animations).toHaveBeenCalled());
    expect(screen.queryByLabelText("已加载预览")).toBeNull();
    entered.resolve();
    expect(await screen.findByLabelText("已加载预览")).toBeInTheDocument();
  } finally {
    Reflect.deleteProperty(HTMLElement.prototype, "getAnimations");
  }
});
