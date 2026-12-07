import { renderHook, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { pool, useObjectURL, usePageLeave } from "./resources";

afterEach(() => vi.restoreAllMocks());

describe("pool", () => {
  it("never runs more than its limit, even as a new task comes when one ends", async () => {
    const run = pool(2);
    let running = 0;
    let most = 0;
    const task = async () => {
      running += 1;
      most = Math.max(most, running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running -= 1;
    };
    const first = [run(task), run(task), run(task)];
    await first[0];
    // A task asked for just as one ended must wait for the one waiting before it.
    await Promise.all([...first, run(task), run(task)]);
    expect(most).toBe(2);
  });
});

describe("useObjectURL", () => {
  it("keeps the URL alive through StrictMode's remount, and revokes it once left", async () => {
    const created = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:one");
    const revoked = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    const blob = new Blob(["x"]);
    const { result, unmount } = renderHook(() => useObjectURL(blob), { wrapper: StrictMode });
    await new Promise((resolve) => setTimeout(resolve));
    expect(result.current).toBe("blob:one");
    expect(revoked).not.toHaveBeenCalled();
    unmount();
    await new Promise((resolve) => setTimeout(resolve));
    expect(revoked).toHaveBeenCalledExactlyOnceWith("blob:one");
    expect(created).toHaveBeenCalledOnce();
  });

  it("makes no URL while rendering, so a render thrown away leaves nothing behind", async () => {
    const created = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:one");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    const blob = new Blob(["x"]);
    // How many URLs were made by the end of each render.
    const madeByRender: number[] = [];
    const { result } = renderHook(() => {
      const url = useObjectURL(blob);
      madeByRender.push(created.mock.calls.length);
      return url;
    });
    expect(madeByRender[0]).toBe(0);
    await waitFor(() => expect(result.current).toBe("blob:one"));
  });

  it("makes a new URL for a blob whose last one was revoked", async () => {
    vi.spyOn(URL, "createObjectURL").mockReturnValueOnce("blob:one").mockReturnValueOnce("blob:two");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    const blob = new Blob(["x"]);
    renderHook(() => useObjectURL(blob)).unmount();
    await new Promise((resolve) => setTimeout(resolve));
    const { result } = renderHook(() => useObjectURL(blob));
    await waitFor(() => expect(result.current).toBe("blob:two"));
  });
});

describe("usePageLeave", () => {
  it("leaves when the page unmounts and when the tab goes, not when it is only hidden", () => {
    const leave = vi.fn();
    const back = vi.fn();
    const page = renderHook(() => usePageLeave(leave, back));
    document.dispatchEvent(new Event("visibilitychange"));
    expect(leave).not.toHaveBeenCalled();
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    expect(leave).toHaveBeenCalledOnce();
    page.unmount();
    expect(leave).toHaveBeenCalledTimes(2);
    // Gone: the window's events no longer reach it.
    window.dispatchEvent(new PageTransitionEvent("pagehide"));
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    expect(leave).toHaveBeenCalledTimes(2);
    expect(back).not.toHaveBeenCalled();
  });

  it("comes back when the browser shows the page it kept, not on its first showing", () => {
    const back = vi.fn();
    renderHook(() => usePageLeave(() => undefined, back));
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: false }));
    expect(back).not.toHaveBeenCalled();
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    expect(back).toHaveBeenCalledOnce();
  });

  it("runs the leave of the latest render", () => {
    const first = vi.fn();
    const latest = vi.fn();
    const page = renderHook(({ leave }) => usePageLeave(leave), { initialProps: { leave: first } });
    page.rerender({ leave: latest });
    page.unmount();
    expect(first).not.toHaveBeenCalled();
    expect(latest).toHaveBeenCalledOnce();
  });

  it("comes back with the back of the latest render", () => {
    const first = vi.fn();
    const latest = vi.fn();
    const page = renderHook(({ back }) => usePageLeave(() => undefined, back), { initialProps: { back: first } });
    page.rerender({ back: latest });
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    expect(first).not.toHaveBeenCalled();
    expect(latest).toHaveBeenCalledOnce();
  });

  it("comes back when StrictMode sets it up again after leaving, as when the browser shows a kept page", () => {
    const leave = vi.fn();
    const back = vi.fn();
    const page = renderHook(() => usePageLeave(leave, back), { wrapper: StrictMode });
    // StrictMode mounted it, left, and mounted it again: each leave has its back.
    expect(leave).toHaveBeenCalledOnce();
    expect(back).toHaveBeenCalledOnce();
    page.unmount();
    expect(leave).toHaveBeenCalledTimes(2);
    expect(back).toHaveBeenCalledOnce();
  });
});
