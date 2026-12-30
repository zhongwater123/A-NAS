import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";

import { dragType, type Music, MusicContext } from "./context";
import styles from "./music.module.css";
import { QueuePanel } from "./QueuePanel";
import { track } from "./testTracks";

function openQueue() {
  const song = track("a", { title: "Alpha" });
  const player = {
    queue: ["a", "a", "a", "missing", "a"],
    current: song,
    index: 1,
    queueTraversal: 0,
    jump: vi.fn(),
    remove: vi.fn(),
    move: vi.fn(),
    enqueue: vi.fn(),
    clearUpcoming: vi.fn(),
  };
  const value = { player, index: { byId: new Map([["a", song]]) } } as unknown as Music;
  const { container } = render(
    <MusicContext.Provider value={value}>
      <QueuePanel onClose={vi.fn()} />
    </MusicContext.Provider>,
  );
  const [first, missing, last] = Array.from(container.querySelectorAll<HTMLElement>("[draggable]"));
  return { player, first, missing, last, panel: screen.getByRole("complementary", { name: "播放队列" }) };
}

// The browser hands over what the drag's start stored: the first upcoming row, or songs of a list.
const row = {
  types: ["application/x-anas-music-queue"],
  getData: () => "2",
  setData: vi.fn(),
};
const songs = { types: [dragType], getData: (type: string) => (type === dragType ? '{"ids":["a","a"]}' : "") };

it("plays, removes, reorders and takes in songs at their place in the queue", () => {
  const { player, first, missing, last, panel } = openQueue();
  expect(within(missing).getByText("不可用的歌曲")).toBeVisible();
  fireEvent.click(within(last).getByRole("button", { name: "播放 Alpha" }));
  expect(player.jump).toHaveBeenCalledWith(4);
  fireEvent.click(within(missing).getByRole("button", { name: "从队列移除 歌曲" }));
  expect(player.remove).toHaveBeenCalledWith(3);
  fireEvent.dragStart(first, { dataTransfer: row });
  expect(row.setData).toHaveBeenCalledWith("application/x-anas-music-queue", "2");
  fireEvent.drop(last, { dataTransfer: row });
  expect(player.move).toHaveBeenLastCalledWith(2, 4, player.queue, 0);
  fireEvent.dragStart(first, { dataTransfer: row });
  fireEvent.drop(panel, { dataTransfer: row });
  expect(player.move).toHaveBeenLastCalledWith(2, 5, player.queue, 0);
  fireEvent.drop(first, { dataTransfer: songs });
  expect(player.enqueue).toHaveBeenCalledExactlyOnceWith(["a", "a"]);
  fireEvent.click(screen.getByRole("button", { name: "清空接下来" }));
  expect(player.clearUpcoming).toHaveBeenCalledOnce();
});

it("marks where a dragged row or song would go", () => {
  const { first, last, panel } = openQueue();
  const marked = () => [last, panel].map((place, at) => place.classList.contains(at ? styles.drop : styles.dropBefore));
  fireEvent.dragStart(first, { dataTransfer: row });
  fireEvent.dragOver(last, { dataTransfer: row });
  expect(marked()).toEqual([true, false]);
  fireEvent.dragOver(panel, { dataTransfer: row });
  expect(marked()).toEqual([false, true]);
  fireEvent.dragEnd(first, { dataTransfer: row });
  expect(marked()).toEqual([false, false]);
  // Songs from a list join the end, wherever they are dropped.
  fireEvent.dragOver(last, { dataTransfer: songs });
  expect(marked()).toEqual([false, true]);
});
