import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { useHistory, useSnapshot } from "./useSnapshot";

afterEach(() => hide(false));
// hide shows or hides the page as a browser does; TanStack Query hears it on
// the window, so the event bubbles there.
function hide(hidden: boolean) {
  Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
  Object.defineProperty(document, "visibilityState", { configurable: true, value: hidden ? "hidden" : "visible" });
  document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
}
// advance moves the clock by ms and 5 ms more, so TanStack Query delivers
// what arrived meanwhile: it tells the hook on a zero-delay timer, which the
// fake clock sets 1 ms ahead when it is set during a tick.
const advance = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
    for (let step = 0; step < 5; step++) await vi.advanceTimersByTimeAsync(1);
  });

it("waits for a slow reading, starts the next two seconds after it and cancels one in flight when it goes", async () => {
  vi.useFakeTimers();
  let finish: (value: string) => void = () => {};
  const read = vi.fn(
    (_signal: AbortSignal) =>
      new Promise<string>((resolve) => {
        finish = resolve;
      }),
  );
  const hook = renderHook(() => useSnapshot(read));
  await advance(6000);
  expect(read).toHaveBeenCalledTimes(1);
  await act(async () => finish("first"));
  await advance(0);
  expect(hook.result.current.data).toBe("first");
  // The answer came 5 ms ago; the next reading starts two seconds after it.
  await advance(1980);
  expect(read).toHaveBeenCalledTimes(1);
  await advance(20);
  expect(read).toHaveBeenCalledTimes(2);
  hook.unmount();
  expect(read.mock.lastCall?.[0].aborted).toBe(true);
});

it("keeps the last data through a failed reading and recovers", async () => {
  vi.useFakeTimers();
  const read = vi
    .fn()
    .mockResolvedValueOnce("first")
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValue("next");
  const hook = renderHook(() => useSnapshot(read));
  await advance(0);
  await advance(2000);
  expect(hook.result.current.data).toBe("first");
  expect(hook.result.current.error).toBeTruthy();
  await advance(2000);
  expect(hook.result.current.data).toBe("next");
  expect(hook.result.current.error).toBe("");
});

it("reads nothing while the page is hidden or the window minimized, and reads again when either shows", async () => {
  vi.useFakeTimers();
  const read = vi.fn(async () => "reading");
  const hook = renderHook(({ shown }) => useSnapshot(read, shown), { initialProps: { shown: true } });
  await advance(0);
  expect(read).toHaveBeenCalledTimes(1);
  await act(async () => hide(true));
  await advance(10_000);
  expect(read).toHaveBeenCalledTimes(1);
  await act(async () => hide(false));
  await advance(0);
  expect(read).toHaveBeenCalledTimes(2);
  hook.rerender({ shown: false });
  await advance(10_000);
  expect(read).toHaveBeenCalledTimes(2);
  hook.rerender({ shown: true });
  await advance(0);
  expect(read).toHaveBeenCalledTimes(3);
});

it.each(["background tab", "minimized window"] as const)(
  "cancels a slow read and resumes with fresh data after a %s",
  async (state) => {
    vi.useFakeTimers();
    let finish: (value: string) => void = () => {};
    const read = vi
      .fn<(_signal: AbortSignal) => Promise<string>>()
      .mockResolvedValueOnce("first")
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      )
      .mockResolvedValue("fresh");
    const hook = renderHook(({ shown }) => useSnapshot(read, shown), { initialProps: { shown: true } });
    await advance(0);
    expect(hook.result.current.data).toBe("first");
    await advance(2000);
    expect(read).toHaveBeenCalledTimes(2);
    const signal = read.mock.lastCall?.[0];
    if (state === "background tab") await act(async () => hide(true));
    else hook.rerender({ shown: false });

    expect(signal?.aborted).toBe(true);
    await act(async () => {
      finish("late");
      hook.result.current.retry();
    });
    await advance(10_000);
    expect(hook.result.current.data).toBe("first");
    expect(hook.result.current.error).toBe("");
    expect(read).toHaveBeenCalledTimes(2);

    if (state === "background tab") await act(async () => hide(false));
    else hook.rerender({ shown: true });
    await advance(0);
    expect(read).toHaveBeenCalledTimes(3);
    expect(hook.result.current.data).toBe("fresh");
  },
);

it("does not start reading until an initially hidden tab becomes visible", async () => {
  vi.useFakeTimers();
  hide(true);
  const read = vi.fn(async () => "first");
  const hook = renderHook(() => useSnapshot(read));
  await advance(6000);
  expect(read).not.toHaveBeenCalled();
  expect(hook.result.current.data).toBeUndefined();
  await act(async () => hide(false));
  await advance(0);
  expect(read).toHaveBeenCalledTimes(1);
  expect(hook.result.current.data).toBe("first");
});

it("keeps the last 60 distinct snapshots", () => {
  const hook = renderHook(({ observedAt }) => useHistory(observedAt ? { observedAt } : undefined), {
    initialProps: { observedAt: "" },
  });
  expect(hook.result.current).toEqual([]);
  for (let index = 0; index < 65; index++) hook.rerender({ observedAt: String(index) });
  // The same snapshot again adds nothing.
  hook.rerender({ observedAt: "64" });
  expect(hook.result.current).toHaveLength(60);
  expect(hook.result.current[0].observedAt).toBe("5");
  expect(hook.result.current.at(-1)?.observedAt).toBe("64");
});
