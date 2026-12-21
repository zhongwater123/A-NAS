import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SharesProvider } from "../shares/SharesProvider";
import { filesHandlers, ownSpace } from "../test/handlers/files";
import { http, server } from "../test/server";
import { FilePanel } from "./FilePanel";
import { usePaneWidths } from "./usePaneWidths";

function Panes() {
  const manager = useRef<HTMLDivElement>(null);
  const panes = usePaneWidths(manager);
  return (
    <div ref={manager} style={panes.style} data-testid="manager">
      <div role="separator" aria-label="left" tabIndex={0} {...panes.resizer("left")} />
      <div role="separator" aria-label="right" tabIndex={0} {...panes.resizer("right")} />
    </div>
  );
}

function pointer(target: Element | Window, type: string, id: number, x: number) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x });
  Object.defineProperty(event, "pointerId", { value: id });
  fireEvent(target, event);
}

function setup() {
  const result = render(<Panes />);
  const manager = screen.getByTestId("manager");
  Object.defineProperty(manager, "clientWidth", { value: 900 });
  const left = screen.getByRole("separator", { name: "left" });
  const width = () => manager.style.getPropertyValue("--file-left-pane");
  return { ...result, left, width };
}

afterEach(() => {
  cleanup();
  // The original implementation only detaches on pointerup.
  pointer(window, "pointerup", 1, 0);
  vi.restoreAllMocks();
});

describe("file pane drag", () => {
  it("ignores another pointer and keeps the owner until its release", () => {
    const { left, width } = setup();
    pointer(left, "pointerdown", 1, 100);
    pointer(window, "pointermove", 2, 140);
    const unrelatedWidth = width();
    pointer(window, "pointerup", 2, 140);
    pointer(window, "pointermove", 1, 120);
    expect([unrelatedWidth, width()]).toEqual(["205px", "225px"]);
  });

  it("does not resize again after cancellation", () => {
    const { left, width } = setup();
    pointer(left, "pointerdown", 1, 100);
    pointer(window, "pointermove", 1, 120);
    pointer(window, "pointercancel", 1, 120);
    pointer(window, "pointermove", 1, 150);
    expect(width()).toBe("225px");
  });

  it("stops on window blur and can start a new drag", () => {
    const { left, width } = setup();
    pointer(left, "pointerdown", 1, 100);
    fireEvent(window, new Event("blur"));
    pointer(window, "pointermove", 1, 150);
    expect(width()).toBe("205px");
    pointer(left, "pointerdown", 2, 100);
    pointer(window, "pointermove", 2, 120);
    pointer(window, "pointerup", 2, 120);
    expect(width()).toBe("225px");
  });

  it("cleans up its pointer listeners when unmounted", () => {
    const { left, unmount } = setup();
    const remove = vi.spyOn(window, "removeEventListener");
    pointer(left, "pointerdown", 1, 100);
    unmount();
    expect(remove).toHaveBeenCalledWith("pointermove", expect.any(Function));
  });
});

it("keeps the actual file panel separators focusable and preserves their keyboard resize direction", async () => {
  server.use(
    ...filesHandlers({ spaces: [ownSpace], entries: [] }),
    http.get("/api/v1/shares/unread", ({ response }) => response(200).json({ received: 0, sent: 0 })),
    http.get("/api/v1/shares/notifications", ({ response }) => response(200).json({ items: [] })),
  );
  const noop = () => {};
  render(
    <SharesProvider userId="user:owner" active={false} onOpen={noop}>
      <FilePanel
        userID="user:owner"
        onIntentHandled={noop}
        onOpenTransfers={noop}
        onOpenPhotos={noop}
        onOpenMedia={noop}
        onOpenMusic={noop}
      />
    </SharesProvider>,
  );
  const left = await screen.findByRole("separator", { name: "调整目录栏宽度" });
  const right = screen.getByRole("separator", { name: "调整详细信息栏宽度" });
  const manager = left.parentElement!;
  Object.defineProperty(manager, "clientWidth", { value: 900 });
  left.focus();
  fireEvent.keyDown(left, { key: "ArrowRight" });
  expect(document.activeElement).toBe(left);
  expect(manager.style.getPropertyValue("--file-left-pane")).toBe("217px");
  right.focus();
  fireEvent.keyDown(right, { key: "ArrowRight" });
  expect(document.activeElement).toBe(right);
  expect(manager.style.getPropertyValue("--file-right-pane")).toBe("226px");
});
