import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { Dock } from "./Dock";

vi.mock("./windowSnapshot", () => ({
  snapshotWindow: vi.fn(async () => undefined),
}));

beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function Fixture() {
  const [minimized, setMinimized] = useState(true);
  return (
    <>
      <button type="button">外部操作</button>
      <Dock
        entries={[{ id: "settings", title: "设置", minimized, opened: 1, icon: () => null, tone: "settings" }]}
        focusedID={minimized ? undefined : "settings"}
        onOpen={() => setMinimized(false)}
        onMinimize={() => setMinimized(true)}
        onClose={() => undefined}
      />
    </>
  );
}

const preview = () => screen.queryByRole("group", { name: "设置窗口预览" });
const outside = () => screen.getByRole("button", { name: "外部操作" });
const icon = (name = "恢复设置") => screen.getByRole("button", { name });
async function advance(ms = 500) {
  await act(async () => vi.advanceTimersByTimeAsync(ms));
}

it("shows the preview on a fresh keyboard focus after activating the icon", async () => {
  render(<Fixture />);
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  act(() => icon().focus());
  await advance();
  expect(preview()).toHaveAttribute("data-state", "open");
  await user.keyboard("{Enter}");
  expect(icon("最小化设置")).toHaveFocus();
  await advance();
  expect(preview()?.getAttribute("data-state")).not.toBe("open");

  act(() => outside().focus());
  await advance();
  act(() => icon("最小化设置").focus());
  await advance();
  expect(preview()).toHaveAttribute("data-state", "open");
});

it("keeps a pointer-dismissed preview closed until the pointer leaves and returns", async () => {
  render(<Fixture />);
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  fireEvent.pointerEnter(icon(), { pointerType: "mouse" });
  await advance();
  expect(preview()).toHaveAttribute("data-state", "open");
  await user.click(icon());
  await advance();
  expect(preview()?.getAttribute("data-state")).not.toBe("open");
  act(() => outside().focus());
  act(() => icon("最小化设置").focus());
  await advance();
  expect(preview()?.getAttribute("data-state")).not.toBe("open");

  fireEvent.pointerLeave(icon("最小化设置"), { pointerType: "mouse" });
  await advance();
  fireEvent.pointerEnter(icon("最小化设置"), { pointerType: "mouse" });
  await advance();
  expect(preview()).toHaveAttribute("data-state", "open");
});
