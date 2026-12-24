import { fireEvent, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { expect, it } from "vitest";

import { usePaneWidths } from "./usePaneWidths";

function Pane() {
  const ref = useRef<HTMLDivElement>(null);
  const panes = usePaneWidths(ref, true);
  return (
    <div ref={ref} style={panes.style} data-testid="pane">
      <div role="separator" aria-label="left" tabIndex={0} {...panes.resizer("left")} />
    </div>
  );
}

function pointer(
  target: Element | Window,
  type: string,
  id: number,
  x: number,
  buttons: number,
  pointerType = "mouse",
) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, buttons });
  Object.defineProperties(event, {
    pointerId: { value: id },
    pointerType: { value: pointerType },
  });
  fireEvent(target, event);
}

function setup() {
  render(<Pane />);
  const pane = screen.getByTestId("pane");
  Object.defineProperty(pane, "clientWidth", { value: 900 });
  return {
    separator: screen.getByRole("separator"),
    width: () => pane.style.getPropertyValue("--file-left-pane"),
  };
}

it("ends a mouse drag when its owner is no longer pressed", () => {
  const { separator, width } = setup();
  pointer(separator, "pointerdown", 1, 100, 1);
  pointer(window, "pointermove", 1, 120, 1);
  pointer(window, "pointermove", 2, 180, 0);
  pointer(window, "pointermove", 1, 140, 0);
  expect(width()).toBe("225px");
  pointer(separator, "pointerdown", 1, 200, 1);
  pointer(window, "pointermove", 1, 230, 1);
  pointer(window, "pointerup", 1, 230, 0);
  expect(width()).toBe("255px");
});

it("starts a fresh mouse resize even if the previous release was missed", () => {
  const { separator, width } = setup();
  pointer(separator, "pointerdown", 1, 100, 1);
  pointer(window, "pointermove", 1, 120, 1);
  pointer(separator, "pointerdown", 1, 200, 1);
  pointer(window, "pointermove", 1, 210, 1);
  pointer(window, "pointerup", 1, 210, 0);
  expect(width()).toBe("235px");
});

it("retains an active touch and ignores a foreign mouse press", () => {
  const { separator, width } = setup();
  pointer(separator, "pointerdown", 1, 100, 1, "touch");
  pointer(separator, "pointerdown", 2, 200, 1);
  pointer(window, "pointermove", 2, 230, 1);
  pointer(window, "pointermove", 1, 120, 0, "touch");
  expect(width()).toBe("225px");
  pointer(window, "pointerup", 1, 120, 0, "touch");
  pointer(window, "pointermove", 1, 150, 0, "touch");
  expect(width()).toBe("225px");
});
