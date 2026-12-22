import { act, createEvent, fireEvent, render, within } from "@testing-library/react";
import { useState } from "react";
import { expect, it, vi } from "vitest";

import { dragType, type Music, MusicContext } from "./context";
import styles from "./music.module.css";
import { usePlayer } from "./player";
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

it.each(["append", "tail", "leave", "end"] as const)("keeps the queue drop cue truthful on %s", (destination) => {
  const a = track("a", { title: "Alpha" });
  const player = {
    queue: ["a", "a", "a"],
    current: a,
    index: 0,
    queueTraversal: 0,
    jump: vi.fn(),
    remove: vi.fn(),
    move: vi.fn(),
    enqueue: vi.fn(),
  };
  const value = { player, index: { byId: new Map([["a", a]]) } } as unknown as Music;
  const { container, getByRole } = render(
    <MusicContext.Provider value={value}>
      <QueuePanel onClose={vi.fn()} />
    </MusicContext.Provider>,
  );
  const panel = getByRole("complementary");
  const [source, row] = Array.from(container.querySelectorAll<HTMLElement>("[draggable]"));
  const category = "application/x-anas-music-queue";
  const reorder = { types: [category], getData: () => "1", setData: vi.fn() };
  if (destination === "append") {
    const external = { types: [dragType], getData: (type: string) => (type === dragType ? '{"ids":["a"]}' : "") };
    fireEvent.dragOver(row, { dataTransfer: external });
    expect(row).not.toHaveClass(styles.dropBefore);
    expect(panel).toHaveClass(styles.drop);
    fireEvent.drop(row, { dataTransfer: external });
    expect(player.enqueue).toHaveBeenCalledExactlyOnceWith(["a"]);
  } else {
    fireEvent.dragStart(source, { dataTransfer: reorder });
    fireEvent.dragOver(row, { dataTransfer: reorder });
    expect(row).toHaveClass(styles.dropBefore);
    if (destination === "tail") {
      fireEvent.dragOver(panel, { dataTransfer: reorder });
      expect(panel).toHaveClass(styles.drop);
    } else if (destination === "leave") {
      const internalLeave = createEvent.dragLeave(row, { dataTransfer: reorder });
      Object.defineProperty(internalLeave, "relatedTarget", { value: row.firstElementChild });
      fireEvent(row, internalLeave);
      expect(row).toHaveClass(styles.dropBefore);
      const externalLeave = createEvent.dragLeave(row, { dataTransfer: reorder });
      Object.defineProperty(externalLeave, "relatedTarget", { value: document.body });
      fireEvent(row, externalLeave);
      expect(panel).not.toHaveClass(styles.drop);
    } else {
      fireEvent.dragEnd(source, { dataTransfer: reorder });
    }
    expect(row).not.toHaveClass(styles.dropBefore);
  }
  expect(player.move).not.toHaveBeenCalled();
});

it("clears a promoted source cue without repainting unchanged upcoming rows", () => {
  const a = track("a", { title: "Alpha" });
  const b = track("b", { title: "Beta" });
  const player = {
    queue: ["a", "b", "a", "a", "a", "a", "a", "a"],
    current: a,
    index: 0,
    queueTraversal: 0,
    jump: vi.fn(),
    remove: vi.fn(),
    move: vi.fn(),
    enqueue: vi.fn(),
  };
  const index = {
    byId: new Map([
      ["a", a],
      ["b", b],
    ]),
  };
  const panel = (next: typeof player) => (
    <MusicContext.Provider value={{ player: next, index } as unknown as Music}>
      <QueuePanel onClose={vi.fn()} />
    </MusicContext.Provider>
  );
  const { container, rerender } = render(panel(player));
  const [source, row] = Array.from(container.querySelectorAll<HTMLElement>("[draggable]"));
  const drag = { types: ["application/x-anas-music-queue"], getData: () => "1", setData: vi.fn() };
  fireEvent.dragStart(source, { dataTransfer: drag });
  fireEvent.dragOver(row.firstElementChild!, { dataTransfer: drag });
  expect(row).toHaveClass(styles.dropBefore);

  count.covers = 0;
  rerender(panel({ ...player, current: b, index: 1 }));
  expect(row).not.toHaveClass(styles.dropBefore);
  expect(count.covers).toBeLessThanOrEqual(2);
});

it("keeps focus on a neighboring remove control after a focused row is removed", () => {
  const tracks = ["A", "B", "C"].map((id) => track(id, { title: id }));
  function TestQueue() {
    const [queue, setQueue] = useState(["A", "B", "C"]);
    const player = {
      queue,
      index: 0,
      current: tracks[0],
      queueTraversal: 0,
      remove: (position: number) => setQueue((previous) => previous.filter((_, index) => index !== position)),
    };
    const value = { player, index: { byId: new Map(tracks.map((item) => [item.id, item])) } } as unknown as Music;
    return (
      <MusicContext.Provider value={value}>
        <QueuePanel onClose={vi.fn()} />
      </MusicContext.Provider>
    );
  }
  const { getByRole } = render(<TestQueue />);
  const buttonB = getByRole("button", { name: "从队列移除 B" });
  buttonB.focus();
  fireEvent.click(buttonB);
  const buttonC = getByRole("button", { name: "从队列移除 C" });
  expect(buttonC).toHaveFocus();
  fireEvent.click(buttonC);
  expect(getByRole("button", { name: "关闭播放队列" })).toHaveFocus();
});

it.each(["focused", "outside", "no-op"] as const)("handles focus on clear upcoming: %s", (mode) => {
  const a = track("a", { title: "Alpha" });
  const b = track("b", { title: "Beta" });
  const c = track("c", { title: "Gamma" });
  const tracks = new Map([
    ["a", a],
    ["b", b],
    ["c", c],
  ]);
  const store = "test.queue-clear-focus";
  localStorage.removeItem(store);
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  const load = vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  let start = () => {};
  const onClose = vi.fn();
  const clear = vi.fn<() => void>();
  function TestQueue() {
    const player = usePlayer({ storageKey: store, ready: true, tracks, onError: vi.fn(), onPlayed: vi.fn() });
    start = () => player.play(["a", "b", "c"], 1);
    clear.mockImplementation(mode === "no-op" ? () => {} : player.clearUpcoming);
    const value = { player: { ...player, clearUpcoming: clear }, index: { byId: tracks } } as unknown as Music;
    return (
      <MusicContext.Provider value={value}>
        <button type="button">其他窗口操作</button>
        <QueuePanel onClose={onClose} />
      </MusicContext.Provider>
    );
  }
  const { getByRole, queryByRole, getByText, unmount } = render(<TestQueue />);
  try {
    act(() => start());
    const button = getByRole("button", { name: "清空接下来" });
    const outside = getByRole("button", { name: "其他窗口操作" });
    (mode === "outside" ? outside : button).focus();
    play.mockClear();
    pause.mockClear();
    load.mockClear();
    fireEvent.click(button);
    expect(clear).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(play).not.toHaveBeenCalled();
    expect(pause).not.toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();
    expect(getByText("Beta")).toBeInTheDocument();
    if (mode === "no-op") {
      expect(button).toHaveFocus();
      expect(getByText("Gamma")).toBeInTheDocument();
    } else {
      expect(button).not.toBeInTheDocument();
      expect(queryByRole("button", { name: "播放 Gamma" })).not.toBeInTheDocument();
      expect(getByText("2 首")).toBeInTheDocument();
      expect(mode === "outside" ? outside : getByRole("button", { name: "关闭播放队列" })).toHaveFocus();
    }
  } finally {
    unmount();
    localStorage.removeItem(store);
    play.mockRestore();
    pause.mockRestore();
    load.mockRestore();
  }
});
