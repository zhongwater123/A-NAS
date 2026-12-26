import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";

import { useSnapshot } from "./useSnapshot";

async function advance(ms = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
    for (let step = 0; step < 5; step++) await vi.advanceTimersByTimeAsync(1);
  });
}

it("joins repeated retry requests to an ongoing cached snapshot recovery", async () => {
  vi.useFakeTimers();
  let finish: (value: string) => void = () => {};
  const read = vi
    .fn<(_signal: AbortSignal) => Promise<string>>()
    .mockResolvedValueOnce("first")
    .mockRejectedValueOnce(new Error("offline"))
    .mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
  const hook = renderHook(() => useSnapshot(read));
  await advance();
  await advance(2000);
  expect(hook.result.current.data).toBe("first");
  expect(hook.result.current.error).toBeTruthy();
  await act(async () => hook.result.current.retry());
  await advance();
  expect(read).toHaveBeenCalledTimes(3);
  const recovering = read.mock.lastCall?.[0];
  await act(async () => {
    hook.result.current.retry();
    hook.result.current.retry();
  });
  await advance();
  expect(read).toHaveBeenCalledTimes(3);
  expect(recovering?.aborted).toBe(false);
  await act(async () => finish("recovered"));
  await advance();
  expect(hook.result.current.data).toBe("recovered");
  expect(hook.result.current.error).toBe("");
  hook.unmount();
});
