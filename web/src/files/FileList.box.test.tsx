import { act, fireEvent, render, screen } from "@testing-library/react";
import { createRef, useState } from "react";
import { afterEach, expect, it, vi } from "vitest";

import { animationFrames } from "../test/canvas";
import { entry } from "../test/handlers/files";
import { FileList } from "./FileList";
import styles from "./files.module.css";
import { browserItem } from "./model";
import { useDragReorder } from "./useDragReorder";
import type { FileOrder } from "./useFileOrder";

const items = [browserItem(entry("Z.txt")), browserItem(entry("A.txt"))];
const [z, a] = items.map((item) => item.id);
const order: FileOrder = { sortBy: "manual", direction: "ascending", pinned: new Set(), manual: [] };
const noop = () => undefined;

const mouse = { pointerId: 7, pointerType: "mouse", button: 0, buttons: 1, clientX: 25, clientY: 45 };
const pen = { ...mouse, pointerId: 8, pointerType: "pen" };
const move = (clientY: number, pointer = mouse) =>
  fireEvent.pointerMove(window, { ...pointer, button: -1, clientX: 120, clientY });
const release = (clientY: number, pointer = mouse) =>
  fireEvent.pointerUp(window, { ...pointer, buttons: 0, clientX: 120, clientY });

// mount shows the two files in a list that starts at (20, 40): Z.txt from
// y = 60 to 88 and A.txt from 100 to 128, both from x = 50 to 110.
function mount() {
  const { queued } = animationFrames();
  const shellRef = createRef<HTMLDivElement>();
  const selections: string[][] = [];
  function List({ query }: { query: string }) {
    const [selected, setSelected] = useState<string[]>([]);
    const dragProps = useDragReorder({ items, order, scope: "box", enabled: true, save: noop });
    return (
      <FileList
        view="list"
        items={items}
        selectedIDs={new Set(selected)}
        order={order}
        loading={false}
        hasSpace
        discoveringSpaces={false}
        readFailed={false}
        query={query}
        viewing={false}
        dragProps={dragProps}
        onSort={noop}
        onSelect={noop}
        onBoxSelect={(ids) => {
          selections.push(ids);
          setSelected(ids);
        }}
        onOpen={noop}
        onContextMenu={noop}
        onClearQuery={noop}
        onKeyDown={(event) => event.ctrlKey && event.preventDefault()}
        shellRef={shellRef}
      />
    );
  }
  const { rerender } = render(<List query="" />);
  const shell = shellRef.current!;
  const rows = screen.getAllByRole("row").slice(1);
  shell.getBoundingClientRect = () => new DOMRect(20, 40, 300, 300);
  rows.forEach((row, index) => {
    row.getBoundingClientRect = () => new DOMRect(50 - shell.scrollLeft, 60 + index * 40 - shell.scrollTop, 60, 28);
  });
  return {
    shell,
    rows,
    selections,
    box: () => shell.querySelector("." + styles.fileSelectionBox),
    search: () => rerender(<List query="txt" />),
    frame: () => act(() => queued.splice(0).forEach((draw) => draw(0))),
  };
}

afterEach(() => vi.restoreAllMocks());

it("selects the files the box touches, wherever the list has scrolled to", () => {
  const { shell, rows, box, selections, frame } = mount();
  fireEvent.pointerDown(shell, mouse);
  expect(selections).toEqual([[]]);
  move(80);
  frame();
  expect(box()).toHaveStyle({ left: "5px", top: "5px", width: "95px", height: "35px" });
  expect(rows.map((row) => row.getAttribute("aria-selected"))).toEqual(["true", "false"]);

  move(85);
  shell.scrollLeft = 6;
  shell.scrollTop = 43;
  frame();
  expect(box()).toHaveStyle({ left: "11px", top: "48px", height: "40px" });
  expect(selections).toEqual([[], [z], [a]]);
  release(85);
  expect(box()).toBeNull();
});

it("takes the last move of a release before the next frame, and no other pointer's", () => {
  const { shell, box, selections, frame } = mount();
  fireEvent.pointerDown(shell, mouse);
  fireEvent.pointerDown(shell, pen);
  move(80, pen);
  release(80, pen);
  move(130);
  release(130);
  expect(selections).toEqual([[], [z, a]]);
  expect(box()).toBeNull();
  move(80);
  frame();
  expect(selections).toHaveLength(2);
});

it("keeps the shown order when dragged upwards, and leaves out a file it only borders on", () => {
  const { shell, selections, frame } = mount();
  fireEvent.pointerDown(shell, { ...mouse, clientX: 120, clientY: 130 });
  fireEvent.pointerMove(window, { ...mouse, button: -1 });
  frame();
  fireEvent.pointerMove(window, { ...mouse, button: -1, clientX: 110 });
  fireEvent.pointerUp(window, { ...mouse, buttons: 0, clientX: 110 });
  expect(selections).toEqual([[], [z, a], []]);
});

type Mounted = ReturnType<typeof mount>;
it.each<{ end: string; stop: (mounted: Mounted) => void }>([
  { end: "the browser cancels the press", stop: () => fireEvent.pointerCancel(window, mouse) },
  { end: "the page loses the focus", stop: () => fireEvent.blur(window) },
  // The button was released outside the page.
  { end: "the mouse comes back without its button", stop: () => move(145, { ...mouse, buttons: 0 }) },
  { end: "a search changes the list", stop: ({ search }) => search() },
  { end: "Escape is pressed", stop: ({ shell }) => fireEvent.keyDown(shell, { key: "Escape" }) },
  { end: "Ctrl+A is pressed", stop: ({ shell }) => fireEvent.keyDown(shell, { key: "a", ctrlKey: true }) },
])("ends when $end, and the next press starts another box", ({ stop }) => {
  const mounted = mount();
  const { shell, box, selections, frame } = mounted;
  fireEvent.pointerDown(shell, mouse);
  move(80);
  frame();
  move(130);
  stop(mounted);
  expect(box()).toBeNull();
  move(130);
  frame();
  release(130);
  expect(selections).toEqual([[], [z]]);

  fireEvent.pointerDown(shell, { ...mouse, clientY: 95 });
  move(135);
  release(135);
  expect(selections).toEqual([[], [z], [], [a]]);
});

it("leaves fingers, the right button, files and buttons alone", () => {
  const { shell, rows, selections, frame } = mount();
  fireEvent.pointerDown(shell, { ...mouse, pointerType: "touch" });
  fireEvent.pointerDown(shell, { ...mouse, button: 2, buttons: 2 });
  fireEvent.pointerDown(screen.getByRole("button", { name: "名称" }), mouse);
  fireEvent.pointerDown(rows[0], mouse);
  move(130);
  frame();
  expect(selections).toEqual([]);
});
