import { fireEvent } from "@testing-library/react";
import { expect } from "vitest";

// jsdom computes exit animation styles but does not run the animation clock.
export function finishExitAnimation(element: HTMLElement) {
  if (!element.isConnected) return;
  expect(element).toHaveAttribute("data-state", "closed");
  const animationName = getComputedStyle(element).animationName;
  fireEvent(element, Object.assign(new Event("animationend", { bubbles: true }), { animationName }));
}
