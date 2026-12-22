import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";

import App from "../App";
import { musicHandlers } from "../test/handlers/music";
import { serveDesktop } from "../test/handlers/shell";
import { sizedScrollers } from "../test/layout";
import { server } from "../test/server";
import { AudioFixture, audios } from "./testAudio";
import { track } from "./testTracks";

sizedScrollers();

it.each([true, false])("retires held seek on real Dock minimize (release hidden=%s)", async (hiddenRelease) => {
  localStorage.clear();
  audios.length = 0;
  vi.stubGlobal("Audio", AudioFixture);
  serveDesktop();
  const song = track("file:seek", { title: "测试播放进度", durationMs: 200_000, transcode: true });
  server.use(...musicHandlers({ tracks: [song] }));
  const user = userEvent.setup();
  const mounted = render(<App />);
  try {
    const desktop = await screen.findByRole("region", { name: "桌面应用" });
    await user.click(within(desktop).getByRole("button", { name: "打开音乐" }));
    const frame = await screen.findByRole("dialog", { name: "音乐" });
    fireEvent.doubleClick(await within(frame).findByText(song.title));
    await waitFor(() => expect(audios[0]?.play).toHaveBeenCalledOnce());
    const audio = audios[0];
    const original = audio.src;
    act(() => {
      audio.currentTime = 17;
      audio.dispatchEvent(new Event("timeupdate"));
    });
    const slider = within(frame).getByRole("slider", { name: "播放进度" });
    const captured = new Set<number>();
    Object.defineProperties(slider, {
      setPointerCapture: { value: (pointer: number) => captured.add(pointer) },
      hasPointerCapture: { value: (pointer: number) => captured.has(pointer) },
      releasePointerCapture: { value: (pointer: number) => captured.delete(pointer) },
      getBoundingClientRect: { value: () => new DOMRect(0, 0, 100, 10) },
    });
    slider.focus();
    fireEvent.pointerDown(slider, { pointerId: 1, button: 0, clientX: 30 });
    fireEvent.pointerMove(slider, { pointerId: 1, clientX: 60 });
    expect(slider).toHaveAttribute("aria-valuenow", "120");
    expect(audio.src).toBe(original);
    const shelf = within(screen.getByRole("navigation", { name: "已打开窗口" }));
    const minimize = shelf.getByRole("button", { name: "最小化音乐" });
    for (let tries = 0; tries < 60 && document.activeElement !== minimize; tries++) await user.tab();
    expect(minimize).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(frame.hidden).toBe(true);
    // The real desktop keeps the subtree mounted; pointer capture is modeled
    // explicitly and no automatic native lostpointercapture is assumed.
    const releasedOnMinimize = !captured.has(1);
    if (hiddenRelease) fireEvent.pointerUp(slider, { pointerId: 1, clientX: 80 });
    const restore = shelf.getByRole("button", { name: "恢复音乐" });
    expect(restore).toBe(minimize);
    await user.keyboard("{Enter}");
    expect(frame.hidden).toBe(false);
    expect(within(frame).getByRole("slider", { name: "播放进度" })).toBe(slider);
    const restoredPreview = slider.getAttribute("aria-valuenow");
    if (!hiddenRelease) {
      fireEvent.pointerMove(slider, { pointerId: 1, clientX: 75 });
      fireEvent.pointerUp(slider, { pointerId: 1, clientX: 80 });
    }
    expect.soft(releasedOnMinimize).toBe(true);
    expect.soft(restoredPreview).toBe("17");
    expect.soft(audio.src).toBe(original);
    expect.soft(audio.play).toHaveBeenCalledOnce();

    const starts = audio.play.mock.calls.length;
    fireEvent.pointerDown(slider, { pointerId: 1, button: 0, clientX: 20 });
    fireEvent.pointerMove(slider, { pointerId: 1, clientX: 40 });
    expect(slider).toHaveAttribute("aria-valuenow", "80");
    fireEvent.pointerUp(slider, { pointerId: 1, clientX: 40 });
    expect(new URL(audio.src, "http://localhost").searchParams.get("start")).toBe("80.000");
    expect(audio.play).toHaveBeenCalledTimes(starts + 1);
    slider.focus();
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    expect(new URL(audio.src, "http://localhost").searchParams.get("start")).toBe("85.000");
  } finally {
    mounted.unmount();
    vi.unstubAllGlobals();
  }
});
