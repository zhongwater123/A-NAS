import { onlineManager } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import { session } from "../test/fixtures";
import { musicHandlers } from "../test/handlers/music";
import { sizedScrollers } from "../test/layout";
import { server } from "../test/server";
import { MusicPanel } from "./MusicPanel";
import { track } from "./testTracks";

sizedScrollers();

let observers: CoverObserver[] = [];
class CoverObserver {
  observed = new Set<Element>();
  disconnected = false;
  constructor(private callback: (items: IntersectionObserverEntry[]) => void) {
    observers.push(this);
  }
  observe(element: Element) {
    this.observed.add(element);
  }
  unobserve(element: Element) {
    this.observed.delete(element);
  }
  disconnect() {
    this.disconnected = true;
    this.observed.clear();
  }
  takeRecords() {
    return [];
  }
  publish(visible: boolean, count = 20) {
    this.callback(
      [...this.observed].map(
        (target, i) =>
          ({
            target,
            isIntersecting: visible && i < count,
            intersectionRatio: visible && i < count ? 1 : 0,
          }) as IntersectionObserverEntry,
      ),
    );
  }
}
const open = async (page: string) => {
  const tracks = Array.from({ length: 48 }, (_, i) =>
    track("file:" + i, {
      title: "歌曲" + i,
      album: "唱片" + i,
      albumId: "album:" + i,
      artist: "歌手甲" + i,
      artists: ["歌手甲" + i],
      coverId: "cover:" + i,
    }),
  );
  server.use(...musicHandlers({ tracks }));
  const mounted = render(
    <div data-window-id="fixture-music">
      <MusicPanel userId="user:u1" />
    </div>,
  );
  fireEvent.click(
    await within(screen.getByRole("navigation", { name: "音乐导航" })).findByRole("button", {
      name: new RegExp("^" + page + " "),
    }),
  );
  const label = (i: number) => (page === "专辑" ? "打开专辑 唱片" + i : "打开歌手 歌手甲" + i);
  const art = (i: number) => screen.getByRole("button", { name: label(i) }).querySelector("img");
  await screen.findByRole("button", { name: label(1) });
  return { art, mounted };
};

beforeEach(() => {
  observers = [];
  vi.stubGlobal("IntersectionObserver", CoverObserver);
  setSession(
    session(
      { id: "user:u1", username: "u1", role: "member" },
      { csrfToken: "csrf", expiresAt: "2026-10-11T00:00:00Z" },
    ),
  );
  window.localStorage.clear();
  onlineManager.setOnline(true);
});
afterEach(() => {
  onlineManager.setOnline(true);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each(["专辑", "歌手"])("retries at most twelve visible actual %s failures once per recovery", async (page) => {
  const { art, mounted } = await open(page);
  const current = observers[0];
  expect(observers).toHaveLength(1);
  const ids = Array.from({ length: 40 }, (_, i) => i);
  const healthy = art(41);
  act(() => onlineManager.setOnline(false));
  for (const i of ids) {
    const img = art(i);
    expect(img).toBeTruthy();
    fireEvent.error(img!);
  }
  expect(current.observed.size).toBe(40);
  // Twenty intersect; twenty already-attempted failures are offscreen.
  act(() => current.publish(true));
  act(() => onlineManager.setOnline(true));
  const retried = ids.filter((i) => art(i));
  expect(retried).toEqual(ids.slice(0, 12));
  expect(art(41)).toBe(healthy);
  for (const i of retried) fireEvent.error(art(i)!);
  act(() => current.publish(true));
  act(() => onlineManager.setOnline(true));
  expect(ids.filter((i) => art(i))).toEqual([]);
  expect(current.observed.size).toBe(40);
  mounted.unmount();
  expect(current.disconnected).toBe(true);
  expect(current.observed.size).toBe(0);
});

it("does not retry old account covers after its session ends", async () => {
  const { art } = await open("专辑");
  act(() => onlineManager.setOnline(false));
  const img = art(1);
  fireEvent.error(img!);
  act(() => observers[0].publish(true));
  setSession(
    session(
      { id: "user:u2", username: "u2", role: "member" },
      { csrfToken: "csrf2", expiresAt: "2026-10-11T00:00:00Z" },
    ),
  );
  act(() => onlineManager.setOnline(true));
  expect(art(1)).toBeNull();
});

it("falls back without retry when visibility cannot be measured", async () => {
  vi.stubGlobal("IntersectionObserver", undefined);
  const { art } = await open("专辑");
  act(() => onlineManager.setOnline(false));
  fireEvent.error(art(1)!);
  act(() => onlineManager.setOnline(true));
  expect(art(1)).toBeNull();
});

it.each(["session", "minimize"])("rechecks %s after recovery was enqueued but before consumption", async (change) => {
  const { art, mounted } = await open("专辑");
  const card = art(1)?.closest("button");
  act(() => onlineManager.setOnline(false));
  fireEvent.error(art(1)!);
  act(() => observers[0].publish(true));
  act(() => {
    onlineManager.setOnline(true);
    if (change === "session") {
      setSession(
        session(
          { id: "user:u2", username: "u2", role: "member" },
          { csrfToken: "csrf2", expiresAt: "2026-10-11T00:00:00Z" },
        ),
      );
    } else {
      mounted.container.querySelector("[data-window-id]")?.setAttribute("hidden", "");
    }
  });
  expect(card?.querySelector("img")).toBeNull();
  if (change === "minimize") {
    await act(async () => mounted.container.querySelector("[data-window-id]")?.removeAttribute("hidden"));
    expect(card?.querySelector("img")).toBeNull();
  }
});

it("recovers only failed visible cells in a four-cover sidebar playlist", async () => {
  const tracks = Array.from({ length: 4 }, (_, i) => track("file:" + i, { title: "歌曲" + i, coverId: "cover:" + i }));
  server.use(
    ...musicHandlers({
      tracks,
      playlists: [
        {
          id: "playlist:four",
          name: "四格封面",
          trackIds: tracks.map(({ id }) => id),
          createdAt: "2026-12-20T00:00:00Z",
          updatedAt: "2026-12-20T00:00:00Z",
        },
      ],
    }),
  );
  render(
    <div data-window-id="fixture-music">
      <MusicPanel userId="user:u1" />
    </div>,
  );
  const navigation = screen.getByRole("navigation", { name: "音乐导航" });
  const playlist = await within(navigation).findByRole("button", { name: /^四格封面/ });
  const images = () => [...playlist.querySelectorAll("img")];
  const before = images();
  expect(before).toHaveLength(4);
  const originalSources = before.map((image) => image.getAttribute("src"));
  expect(new Set(originalSources).size).toBe(4);
  act(() => playlist.focus());

  act(() => onlineManager.setOnline(false));
  for (const image of before.slice(0, 3)) fireEvent.error(image);
  expect.soft(images()).toEqual([before[3]]);
  const tracker = observers[0];
  expect.soft(tracker.observed.size).toBe(3);
  act(() => tracker.publish(true, 2));
  act(() => onlineManager.setOnline(true));

  const after = images();
  expect(after.map((image) => image.getAttribute("src"))).toEqual([
    originalSources[0],
    originalSources[1],
    originalSources[3],
  ]);
  expect(after[0]).not.toBe(before[0]);
  expect(after[1]).not.toBe(before[1]);
  expect(after[2]).toBe(before[3]);
  expect(within(navigation).getByRole("button", { name: /^四格封面/ })).toBe(playlist);
  expect(playlist).toHaveFocus();
  expect(after.every((image) => image.alt === "")).toBe(true);

  act(() => tracker.publish(true));
  act(() => onlineManager.setOnline(true));
  expect(images()).toEqual(after);
});

it("tries the original player cover afresh when returning to a track after reconnect", async () => {
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => undefined);
  const a = track("file:a", { title: "晴天", coverId: "cover:a" });
  const b = track("file:b", { title: "雨天", coverId: "cover:b" });
  server.use(...musicHandlers({ tracks: [a, b] }));
  render(<MusicPanel userId="user:u1" />);
  const rowA = await screen.findByRole("row", { name: /晴天/ });
  const rowB = await screen.findByRole("row", { name: /雨天/ });
  const player = within(screen.getByRole("contentinfo", { name: "播放控制" }));
  const art = () => player.getByRole("button", { name: "打开正在播放" }).querySelector("img");
  fireEvent.doubleClick(rowA);
  await waitFor(() => expect(art()?.getAttribute("src")).toContain("cover%3Aa"));
  act(() => onlineManager.setOnline(false));
  fireEvent.error(art()!);
  expect(art()).toBeNull();

  fireEvent.doubleClick(rowB);
  await waitFor(() => expect(art()?.getAttribute("src")).toContain("cover%3Ab"));
  const healthy = art();
  act(() => observers[0].publish(true));
  act(() => onlineManager.setOnline(true));
  expect(art()).toBe(healthy);

  fireEvent.doubleClick(rowA);
  expect(player.getByTitle("晴天")).toBeVisible();
  expect(art()).not.toBeNull();
  expect(art()?.getAttribute("src")).toContain("cover%3Aa");
});
