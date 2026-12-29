import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { type Music, MusicContext } from "./context";
import { buildIndex } from "./library";
import { PlayerBar } from "./PlayerBar";
import { usePlayer } from "./player";
import { AudioFixture, audios } from "./testAudio";
import { track } from "./testTracks";

const index = buildIndex([
  track("a", { title: "第一首", durationMs: 100_000 }),
  track("b", { title: "第二首", durationMs: 100_000 }),
]);

function Window() {
  const player = usePlayer({ storageKey: "bar", tracks: index.byId, ready: true, onPlayed: vi.fn(), onError: vi.fn() });
  return (
    <MusicContext.Provider value={{ index, player, favorites: new Set() } as unknown as Music}>
      <PlayerBar view={undefined} onView={vi.fn()} />
    </MusicContext.Provider>
  );
}

beforeEach(() => {
  audios.length = 0;
  vi.stubGlobal("Audio", AudioFixture);
  localStorage.setItem("bar", JSON.stringify({ queue: ["a", "b"], index: 0 }));
});
afterEach(() => vi.unstubAllGlobals());

// open shows the bar with its slider 100 px long; jsdom captures no pointer itself.
function open(name: string) {
  render(<Window />);
  const slider = screen.getByRole("slider", { name });
  const captured = new Set<number>();
  Object.defineProperties(slider, {
    setPointerCapture: { value: (id: number) => captured.add(id) },
    hasPointerCapture: { value: (id: number) => captured.has(id) },
    releasePointerCapture: { value: (id: number) => captured.delete(id) },
    getBoundingClientRect: { value: () => new DOMRect(0, 0, 100, 10) },
  });
  const drag = (type: "pointerDown" | "pointerMove" | "pointerUp" | "pointerCancel", clientX = 0, pointerId = 1) =>
    fireEvent[type](slider, { pointerId, button: 0, clientX });
  return { slider, drag, audio: audios[0] };
}

it("shows and changes the order of play", () => {
  render(<Window />);
  const button = (name: string) => screen.getByRole("button", { name });
  fireEvent.click(button("随机播放"));
  expect(button("随机播放")).toHaveAttribute("aria-pressed", "true");
  for (const repeat of ["列表播放完停止", "列表循环", "单曲循环"]) fireEvent.click(button(repeat));
  expect(button("列表播放完停止")).toBeVisible();
});

it("seeks where a drag along the song ends, and by arrow keys", () => {
  const { slider, drag, audio } = open("播放进度");
  drag("pointerDown", 35);
  drag("pointerMove", 50);
  expect(slider).toHaveAttribute("aria-valuenow", "50");
  expect(audio.currentTime).toBe(0);
  drag("pointerUp", 65);
  expect(audio.currentTime).toBe(65);
  expect(screen.getByText("1:05")).toBeVisible();
  expect(screen.getByText("1:40")).toBeVisible();
  expect(audio.play).not.toHaveBeenCalled();
  fireEvent.keyDown(slider, { key: "ArrowRight" });
  expect(audio.currentTime).toBe(70);
  expect(slider).toHaveAttribute("aria-valuenow", "70");
});

it("does not apply a drag to the song that started meanwhile, nor one the system cancelled", () => {
  const { slider, drag, audio } = open("播放进度");
  drag("pointerDown", 30);
  drag("pointerCancel", 0, 2);
  expect(slider).toHaveAttribute("aria-valuenow", "30");
  drag("pointerCancel");
  drag("pointerUp", 80);
  expect(audio.currentTime).toBe(0);

  fireEvent.click(screen.getByRole("button", { name: "播放" }));
  drag("pointerDown", 60);
  audio.fire("ended");
  expect(screen.getByText("第二首")).toBeVisible();
  expect(slider).toHaveAttribute("aria-valuenow", "0");
  drag("pointerUp", 70);
  expect(audio.currentTime).toBe(0);
});

it("changes the volume during the drag and brings it back after mute", () => {
  const { slider, drag, audio } = open("音量");
  drag("pointerDown", 45);
  expect(audio.volume).toBe(0.45);
  drag("pointerMove", 55);
  expect(audio.volume).toBe(0.55);
  fireEvent.click(screen.getByRole("button", { name: "静音" }));
  expect(audio.muted).toBe(true);
  expect(slider).toHaveAttribute("aria-valuenow", "0");
  fireEvent.click(screen.getByRole("button", { name: "取消静音" }));
  expect(audio.muted).toBe(false);
  expect(slider).toHaveAttribute("aria-valuenow", "55");
});
