import { act, fireEvent, render } from "@testing-library/react";
import { expect, it, vi } from "vitest";

import { RetryImage } from "./RetryImage";

it("retries a transient remote image error twice and then keeps the fallback", () => {
  vi.useFakeTimers();
  try {
    const { container, getByText } = render(<RetryImage src="/frame?at=1" fallback={<span>Unavailable</span>} />);
    const image = () => container.querySelector("img") as HTMLImageElement;
    fireEvent.error(image());
    expect(getByText("Unavailable")).toBeVisible();
    act(() => vi.advanceTimersByTime(1_000));
    expect(image()).toHaveAttribute("src", "/frame?at=1&retry=1");
    fireEvent.error(image());
    act(() => vi.advanceTimersByTime(3_000));
    expect(image()).toHaveAttribute("src", "/frame?at=1&retry=2");
    fireEvent.error(image());
    act(() => vi.runAllTimers());
    expect(getByText("Unavailable")).toBeVisible();
    expect(image()).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});
