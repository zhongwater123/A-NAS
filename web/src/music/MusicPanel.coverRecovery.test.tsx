import { onlineManager } from "@tanstack/react-query";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import { session } from "../test/fixtures";
import { musicHandlers } from "../test/handlers/music";
import { server } from "../test/server";
import { MusicPanel } from "./MusicPanel";
import { track } from "./testTracks";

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
  publish(visible: boolean) {
    this.callback(
      [...this.observed].map(
        (target, i) =>
          ({
            target,
            isIntersecting: visible && i < 20,
            intersectionRatio: visible && i < 20 ? 1 : 0,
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
