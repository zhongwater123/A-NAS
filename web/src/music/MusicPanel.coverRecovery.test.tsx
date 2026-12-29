import { onlineManager } from "@tanstack/react-query";
import { act, fireEvent, screen } from "@testing-library/react";
import { expect, it, onTestFinished, vi } from "vitest";

import { goTo, openMusic, setupMusicPanel } from "./testMusicPanel";
import { track } from "./testTracks";

setupMusicPanel();

it("loads failed covers again when the connection is back: twelve at most, and only those in view", async () => {
  const observed = new Set<Element>();
  let look: (inView: number) => void = () => undefined;
  class Observer {
    constructor(report: (entries: Partial<IntersectionObserverEntry>[]) => void) {
      look = (inView) =>
        report(
          [...observed].map((target, position) => ({
            target,
            isIntersecting: position < inView,
            intersectionRatio: position < inView ? 1 : 0,
          })),
        );
    }
    observe = (element: Element) => observed.add(element);
    unobserve = (element: Element) => observed.delete(element);
    disconnect = () => observed.clear();
    takeRecords = () => [];
  }
  vi.stubGlobal("IntersectionObserver", Observer);
  onTestFinished(() => {
    onlineManager.setOnline(true);
    vi.unstubAllGlobals();
  });
  const albums = Array.from({ length: 20 }, (_, i) => `唱片${i}`);
  await openMusic({
    tracks: albums.map((album) => track(`file:${album}`, { album, albumId: album, coverId: `cover:${album}` })),
  });
  await goTo("专辑");
  const cards = albums.map((album) => screen.getByRole("button", { name: `打开专辑 ${album}` }));
  // shown are the places of the albums with a cover; the others fell back to a drawn one.
  const shown = () => cards.flatMap((card, position) => (card.querySelector("img") ? [position] : []));
  const fail = (failed: HTMLElement[]) => {
    act(() => onlineManager.setOnline(false));
    for (const card of failed) fireEvent.error(card.querySelector("img")!);
  };
  const reconnect = (inView: number) =>
    act(() => {
      look(inView);
      onlineManager.setOnline(true);
    });

  fail(cards.slice(0, 19));
  expect(shown()).toEqual([19]);
  reconnect(3);
  expect(shown()).toEqual([0, 1, 2, 19]);
  fail(cards.slice(0, 3));
  reconnect(15);
  expect(shown()).toHaveLength(13);
});
