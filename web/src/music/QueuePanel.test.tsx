import { fireEvent, render, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";

import { dragType, type Music, MusicContext } from "./context";
import styles from "./music.module.css";
import { QueuePanel } from "./QueuePanel";
import { track } from "./testTracks";

const count = vi.hoisted(() => ({ covers: 0 }));
vi.mock("./context", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./context")>();
  return {
    ...actual,
    Cover: (props: Parameters<typeof actual.Cover>[0]) => {
      count.covers++;
      return <actual.Cover {...props} />;
    },
  };
});

it("only repaints the old and new drop targets and preserves absolute queue positions", () => {
  const a = track("a", { title: "Alpha" });
  const player = {
    queue: ["a", "a", "a", "missing", "a"],
    current: a,
    index: 1,
    queueTraversal: 0,
    jump: vi.fn(),
    remove: vi.fn(),
    move: vi.fn(),
    enqueue: vi.fn(),
    clearUpcoming: vi.fn(),
  };
  const value = { player, index: { byId: new Map([["a", a]]) } } as unknown as Music;
  const { container, getByRole, getByText } = render(
    <MusicContext.Provider value={value}>
      <QueuePanel onClose={vi.fn()} />
    </MusicContext.Provider>,
  );
  const [first, missing, duplicate] = Array.from(container.querySelectorAll<HTMLElement>("[draggable]"));
  expect(getByText("不可用的歌曲")).toBeInTheDocument();
  const category = "application/x-anas-music-queue";
  const reorder = { types: [category], getData: vi.fn().mockReturnValue("2"), setData: vi.fn() };
  fireEvent.dragStart(first, { dataTransfer: reorder });
  expect(reorder.setData).toHaveBeenCalledWith(category, "2");
  count.covers = 0;
  fireEvent.dragOver(first, { dataTransfer: reorder });
  expect(first).toHaveClass(styles.dropBefore);
  expect(count.covers).toBeLessThanOrEqual(2);
  count.covers = 0;
  fireEvent.dragOver(duplicate, { dataTransfer: reorder });
  expect(first).not.toHaveClass(styles.dropBefore);
  expect(duplicate).toHaveClass(styles.dropBefore);
  expect(count.covers).toBeLessThanOrEqual(3);
  fireEvent.drop(duplicate, { dataTransfer: reorder });
  expect(player.move).toHaveBeenLastCalledWith(2, 4, player.queue, 0);
  fireEvent.dragStart(first, { dataTransfer: reorder });
  fireEvent.drop(getByRole("complementary"), { dataTransfer: reorder });
  expect(player.move).toHaveBeenLastCalledWith(2, 5, player.queue, 0);
  fireEvent.click(within(duplicate).getByRole("button", { name: "播放 Alpha" }));
  expect(player.jump).toHaveBeenCalledWith(4);
  fireEvent.click(within(missing).getByRole("button", { name: "从队列移除 歌曲" }));
  expect(player.remove).toHaveBeenCalledWith(3);
  const external = { types: [dragType], getData: (type: string) => (type === dragType ? '{"ids":["a","a"]}' : "") };
  fireEvent.drop(first, { dataTransfer: external });
  expect(player.enqueue).toHaveBeenCalledWith(["a", "a"]);
});
