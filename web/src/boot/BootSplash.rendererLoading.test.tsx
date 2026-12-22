import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, expect, it, vi } from "vitest";

import type { BootIdentHooks } from "./bootIdent";

const key = (id: string) => `a-nas.boot-ident.seen.v1:${id}`;
const owner = "owner";
const other = "other";
const start = vi.fn((_canvas: HTMLCanvasElement, _hooks: BootIdentHooks) => ({
  skip: vi.fn(),
  stop: vi.fn(),
}));

async function splashWithRenderer(load: () => Promise<unknown>) {
  vi.doMock("./crtRenderer", load);
  vi.doMock("./bootIdent", async (original) => ({
    ...(await original<typeof import("./bootIdent")>()),
    startBootIdent: start,
  }));
  vi.resetModules();
  return (await import("./BootSplash")).BootSplash;
}
function held() {
  let release!: (module: unknown) => void;
  let reject!: (error: unknown) => void;
  const result = new Promise<unknown>((resolve, fail) => {
    release = resolve;
    reject = fail;
  });
  const load = vi.fn(() => result);
  return { release, reject, load };
}
const renderer = { createRenderer: vi.fn() };
const flushModules = async () => {
  await act(async () => {
    await vi.dynamicImportSettled();
  });
};
function storage(id: string) {
  fireEvent(window, new StorageEvent("storage", { key: key(id), newValue: "1" }));
}
afterEach(() => {
  cleanup();
  vi.doUnmock("./crtRenderer");
  vi.doUnmock("./bootIdent");
  vi.resetModules();
  vi.unstubAllGlobals();
  localStorage.clear();
  start.mockClear();
});

it("does not evaluate the CRT module for seen accounts or reduced motion", async () => {
  const load = vi.fn(async () => renderer);
  const BootSplash = await splashWithRenderer(load);
  localStorage.setItem(key(owner), "1");
  const { container, rerender } = render(<BootSplash key={owner} userId={owner} />);
  expect(container.firstChild).toBeNull();
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  rerender(<BootSplash key={other} userId={other} />);
  await flushModules();
  expect(container.firstChild).toBeNull();
  expect(load).not.toHaveBeenCalled();
  expect(start).not.toHaveBeenCalled();
});

it.each(["key", "pointer", "storage"] as const)(
  "retires a pending renderer on %s without a seen marker",
  async (action) => {
    const download = held();
    const BootSplash = await splashWithRenderer(download.load);
    const { container } = render(<BootSplash userId={owner} />);
    await waitFor(() => expect(download.load).toHaveBeenCalledOnce());
    storage(other);
    expect(container.querySelector("canvas")).not.toBeNull();
    expect(start).not.toHaveBeenCalled();
    if (action === "key") {
      const page = vi.fn();
      document.body.addEventListener("keydown", page);
      try {
        const press = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
        fireEvent(document.body, press);
        expect(press.defaultPrevented).toBe(true);
        expect(page).not.toHaveBeenCalled();
      } finally {
        document.body.removeEventListener("keydown", page);
      }
    } else if (action === "pointer") {
      fireEvent.pointerDown(container.firstElementChild!);
    } else {
      storage(owner);
    }
    expect(container.firstChild).toBeNull();
    download.release(renderer);
    await flushModules();
    expect(start).not.toHaveBeenCalled();
    expect(localStorage.getItem(key(owner))).toBeNull();
  },
);

it("does not start a retired account, and starts only the live StrictMode owner", async () => {
  const download = held();
  const BootSplash = await splashWithRenderer(download.load);
  const { container, rerender, unmount } = render(
    <StrictMode>
      <BootSplash key={owner} userId={owner} />
    </StrictMode>,
  );
  await waitFor(() => expect(download.load).toHaveBeenCalledOnce());
  const retiredCanvas = container.querySelector("canvas")!;
  rerender(
    <StrictMode>
      <BootSplash key={other} userId={other} />
    </StrictMode>,
  );
  download.release(renderer);
  await flushModules();
  expect(start).toHaveBeenCalledOnce();
  expect(start.mock.calls[0][0]).toBe(container.querySelector("canvas"));
  expect(start.mock.calls[0][0]).not.toBe(retiredCanvas);
  const hooks = start.mock.calls[0][1];
  act(() => hooks.onShow());
  expect(localStorage.getItem(key(other))).toBe("1");
  expect(localStorage.getItem(key(owner))).toBeNull();
  unmount();
  expect(start.mock.results[0].value.stop).toHaveBeenCalledOnce();
  localStorage.removeItem(key(other));
  act(() => hooks.onShow());
  expect(localStorage.getItem(key(other))).toBeNull();
});

it("hands over to the desktop on a failed module without marking seen", async () => {
  const download = held();
  const BootSplash = await splashWithRenderer(download.load);
  const { container } = render(<BootSplash userId={owner} />);
  await waitFor(() => expect(download.load).toHaveBeenCalledOnce());
  download.reject(new TypeError("module unavailable"));
  await flushModules();
  expect(container.firstChild).toBeNull();
  expect(localStorage.getItem(key(owner))).toBeNull();
  expect(start).not.toHaveBeenCalled();
});

it("releases the desktop if the optional renderer never arrives, without reviving on late arrival", async () => {
  const download = held();
  const BootSplash = await splashWithRenderer(download.load);
  const { container } = render(<BootSplash userId={owner} />);
  await waitFor(() => expect(download.load).toHaveBeenCalledOnce());
  expect(container.querySelector("canvas")).not.toBeNull();
  await waitFor(() => expect(container.firstChild).toBeNull(), { timeout: 3000 });
  download.release(renderer);
  await flushModules();
  expect(start).not.toHaveBeenCalled();
  expect(localStorage.getItem(key(owner))).toBeNull();
});

it("clears the preparation deadline once playback begins", async () => {
  const download = held();
  const BootSplash = await splashWithRenderer(download.load);
  const { container } = render(<BootSplash userId={owner} />);
  await waitFor(() => expect(download.load).toHaveBeenCalledOnce());
  download.release(renderer);
  await flushModules();
  expect(start).toHaveBeenCalledOnce();
  const hooks = start.mock.calls[0][1];
  act(() => hooks.onShow());
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 2100));
  });
  expect(container.querySelector("canvas")).not.toBeNull();
  expect(localStorage.getItem(key(owner))).toBe("1");
  act(() => hooks.onDone());
  expect(container.firstChild).toBeNull();
});

it.each(["stored", "motion"] as const)("rechecks changed %s eligibility when code arrives", async (change) => {
  const download = held();
  const BootSplash = await splashWithRenderer(download.load);
  const { container } = render(<BootSplash userId={owner} />);
  await waitFor(() => expect(download.load).toHaveBeenCalledOnce());
  if (change === "stored") localStorage.setItem(key(owner), "1");
  else vi.stubGlobal("matchMedia", () => ({ matches: true }));
  download.release(renderer);
  await flushModules();
  expect(container.firstChild).toBeNull();
  expect(start).not.toHaveBeenCalled();
  expect(localStorage.getItem(key(owner))).toBe(change === "stored" ? "1" : null);
});

it("releases the desktop if starting the downloaded renderer throws", async () => {
  const download = held();
  const BootSplash = await splashWithRenderer(download.load);
  start.mockImplementationOnce(() => {
    throw new Error("canvas initialization failed");
  });
  const { container } = render(<BootSplash userId={owner} />);
  await waitFor(() => expect(download.load).toHaveBeenCalledOnce());
  download.release(renderer);
  await flushModules();
  expect(start).toHaveBeenCalledOnce();
  expect(container.firstChild).toBeNull();
  expect(localStorage.getItem(key(owner))).toBeNull();
  const next = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
  fireEvent(document.body, next);
  expect(next.defaultPrevented).toBe(false);
});

it("does not consume keys once its overlay is retired, even before listener removal finishes", async () => {
  const download = held();
  const BootSplash = await splashWithRenderer(download.load);
  const added = vi.spyOn(window, "addEventListener");
  const { container } = render(<BootSplash userId={owner} />);
  await waitFor(() => expect(download.load).toHaveBeenCalledOnce());
  download.release(renderer);
  await flushModules();
  const owned = added.mock.calls.find(([type, , options]) => type === "keydown" && options === true)?.[1];
  expect(owned).toBeDefined();
  const remove = window.removeEventListener.bind(window);
  const removal = vi.spyOn(window, "removeEventListener").mockImplementation((type, listener, options) => {
    // Hold only this listener's passive removal to model the interval after
    // the overlay no longer owns input, but the browser still calls it.
    if (type === "keydown" && listener === owned) return;
    remove(type, listener, options);
  });
  const page = vi.fn();
  document.body.addEventListener("keydown", page);
  try {
    const hooks = start.mock.calls[0][1];
    act(() => hooks.onDone());
    expect(container.firstChild).toBeNull();
    const next = new KeyboardEvent("keydown", { key: "ArrowLeft", altKey: true, bubbles: true, cancelable: true });
    fireEvent(document.body, next);
    expect(next.defaultPrevented).toBe(false);
    expect(page).toHaveBeenCalledOnce();
    expect(localStorage.getItem(key(owner))).toBeNull();
  } finally {
    document.body.removeEventListener("keydown", page);
    if (owned) remove("keydown", owned, true);
    removal.mockRestore();
    added.mockRestore();
  }
});
