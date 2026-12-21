import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { createRef, type KeyboardEvent, type MouseEvent, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { animationFrames } from "../test/canvas";
import { entry } from "../test/handlers/files";
import { FileList } from "./FileList";
import styles from "./files.module.css";
import { browserItem, type FileView } from "./model";
import { useDragReorder } from "./useDragReorder";
import type { FileOrder } from "./useFileOrder";

const items = [browserItem(entry("Z.txt")), browserItem(entry("A.txt"))];
const order: FileOrder = { sortBy: "manual", direction: "ascending", pinned: new Set(), manual: [] };
const press = { pointerId: 7, pointerType: "mouse", button: 0, buttons: 1, clientX: 25, clientY: 45 };
const penPress = { ...press, pointerId: 8, pointerType: "pen" };
const move = (clientY: number, pointer = press) =>
  fireEvent.pointerMove(window, { ...pointer, button: -1, clientX: 120, clientY });
const release = (clientY: number, pointer = press) =>
  fireEvent.pointerUp(window, { ...pointer, buttons: 0, clientX: 120, clientY });

function mount(view: FileView) {
  const { queued, cancelled } = animationFrames();
  const tick = () =>
    act(() => {
      for (const frame of queued.splice(0)) frame(0);
    });
  const shellRef = createRef<HTMLDivElement>();
  const selections: string[][] = [];
  const rowRender = vi.fn();
  const select = vi.fn();
  const open = vi.fn();
  const context = vi.fn((event: MouseEvent) => event.stopPropagation());
  const key = vi.fn((event: KeyboardEvent) => {
    if (event.ctrlKey) event.preventDefault();
  });
  function List({ query }: { query: string }) {
    const [selected, setSelected] = useState<string[]>([]);
    const drag = useDragReorder({ items, order, scope: "box", enabled: true, save: vi.fn() });
    return (
      <FileList
        view={view}
        items={items}
        selectedIDs={new Set(selected)}
        order={order}
        loading={false}
        hasSpace
        discoveringSpaces={false}
        readFailed={false}
        query={query}
        viewing={false}
        dragProps={(item) => {
          rowRender();
          return drag(item);
        }}
        onSort={vi.fn()}
        onSelect={select}
        onBoxSelect={(ids) => {
          selections.push(ids);
          setSelected(ids);
        }}
        onOpen={open}
        onContextMenu={context}
        onClearQuery={vi.fn()}
        onKeyDown={key}
        shellRef={shellRef}
      />
    );
  }
  const { unmount, rerender } = render(<List query="" />);
  const shell = shellRef.current!;
  const rows =
    view === "list"
      ? within(screen.getByRole("table", { name: "文件列表" }))
          .getAllByRole("row")
          .slice(1)
      : within(screen.getByRole("listbox", { name: "文件图标" })).getAllByRole("option");
  shell.getBoundingClientRect = () => new DOMRect(20, 40, 300, 300);
  const bounds = vi.fn(
    (index: number) => new DOMRect(50 - shell.scrollLeft, 60 + index * 40 - shell.scrollTop, 60, 28),
  );
  rows.forEach((row, index) => {
    row.getBoundingClientRect = () => bounds(index);
  });
  const box = () => shell.querySelector("." + styles.fileSelectionBox);
  const filter = () => rerender(<List query="txt" />);
  return {
    shell,
    rows,
    box,
    selections,
    queued,
    tick,
    cancelled,
    bounds,
    rowRender,
    unmount,
    filter,
    select,
    open,
    context,
    key,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe.each(["list", "icons"] as const)("selection box (%s)", (view) => {
  it("reads each row once per frame and moves the box alone while the same IDs stay selected", () => {
    const { shell, box, selections, queued, tick, bounds, rowRender } = mount(view);
    fireEvent.pointerDown(shell, press);
    for (let i = 0; i < 120; i++) move(i % 2 === 0 ? 130 : 80);
    expect(queued).toHaveLength(1);
    expect(bounds).not.toHaveBeenCalled();
    expect(selections).toEqual([[]]);
    tick();
    expect(bounds).toHaveBeenCalledTimes(items.length);
    expect(selections).toEqual([[], ["file:Z.txt"]]);
    rowRender.mockClear();
    move(85);
    tick();
    expect(box()).toHaveStyle({ height: "40px" });
    expect(rowRender).not.toHaveBeenCalled();
    expect(selections).toHaveLength(2);

    move(85);
    shell.scrollLeft = 6;
    shell.scrollTop = 43;
    tick();
    expect(box()).toHaveStyle({ left: "11px", top: "48px" });
    expect(selections.at(-1)).toEqual(["file:A.txt"]);
    release(85);
    expect(bounds).toHaveBeenCalledTimes(items.length * 3);
    expect(box()).toBeNull();
  });

  it("ignores unrelated pointers and commits the owner's last move on release before a frame", () => {
    const { shell, rows, box, selections, queued, tick, bounds, cancelled } = mount(view);
    fireEvent.pointerDown(shell, press);
    fireEvent.pointerDown(shell, penPress);
    move(80, penPress);
    fireEvent.pointerCancel(window, { ...penPress, button: -1, buttons: 0 });
    fireEvent.lostPointerCapture(shell, { ...penPress, button: -1, buttons: 0 });
    release(80, penPress);
    expect(queued).toHaveLength(0);
    expect(selections).toEqual([[]]);
    move(80);
    move(130);
    move(80, penPress);
    release(130);
    expect(selections).toEqual([[], ["file:Z.txt", "file:A.txt"]]);
    expect(rows[1]).toHaveAttribute("aria-selected", "true");
    expect(cancelled).toHaveBeenCalledOnce();
    expect(box()).toBeNull();
    move(80);
    tick();
    expect(bounds).toHaveBeenCalledTimes(items.length);
    expect(selections).toHaveLength(2);
  });

  it("keeps display order when dragging backwards and excludes an edge-only contact", () => {
    const { shell, selections, tick } = mount(view);
    fireEvent.pointerDown(shell, { ...press, clientX: 120, clientY: 130 });
    fireEvent.pointerMove(window, { ...press, button: -1 });
    tick();
    expect(selections.at(-1)).toEqual(["file:Z.txt", "file:A.txt"]);
    fireEvent.pointerMove(window, { ...press, button: -1, clientX: 110 });
    fireEvent.pointerUp(window, { ...press, buttons: 0, clientX: 110 });
    expect(selections).toEqual([[], ["file:Z.txt", "file:A.txt"], []]);
  });

  it("retires a missed release before unpressed moves can change the selection", () => {
    const { shell, box, selections, tick, bounds, cancelled } = mount(view);
    fireEvent.pointerDown(shell, press);
    move(80);
    tick();
    expect(selections).toEqual([[], ["file:Z.txt"]]);

    move(130);
    move(145, { ...press, buttons: 0 });
    tick();
    move(130, { ...press, buttons: 0 });
    tick();
    expect(selections).toEqual([[], ["file:Z.txt"]]);
    expect(bounds).toHaveBeenCalledTimes(items.length);
    expect(box()).toBeNull();
    expect(cancelled).toHaveBeenCalledOnce();
  });

  it("starts a fresh box on the owner's next press even without a release or hover", () => {
    const { shell, box, selections, tick, bounds, cancelled } = mount(view);
    fireEvent.pointerDown(shell, press);
    move(80);
    tick();
    move(130);

    fireEvent.pointerDown(shell, { ...press, clientY: 95 });
    move(135);
    release(135);
    tick();
    expect(selections).toEqual([[], ["file:Z.txt"], [], ["file:A.txt"]]);
    expect(bounds).toHaveBeenCalledTimes(items.length * 2);
    expect(box()).toBeNull();
    expect(cancelled).toHaveBeenCalledTimes(2);
  });

  it.each(["cancel", "lost capture", "blur", "unmount", "filter", "Escape", "Ctrl+A"])(
    "discards pending and later moves on %s",
    (end) => {
      const { shell, box, selections, tick, bounds, cancelled, unmount, filter } = mount(view);
      fireEvent.pointerDown(shell, press);
      move(80);
      tick();
      expect(box()).not.toBeNull();
      move(130);
      if (end === "cancel") fireEvent.pointerCancel(window, { ...press, button: -1, buttons: 0 });
      if (end === "lost capture") fireEvent.lostPointerCapture(shell, { ...press, button: -1, buttons: 0 });
      if (end === "blur") fireEvent.blur(window);
      if (end === "unmount") unmount();
      if (end === "filter") filter();
      if (end === "Escape") fireEvent.keyDown(shell, { key: "Escape" });
      if (end === "Ctrl+A") fireEvent.keyDown(shell, { key: "a", ctrlKey: true });
      expect(box()).not.toBeInTheDocument();
      move(120);
      release(120);
      // The frame mock deliberately lets us run even a cancelled callback.
      tick();
      expect(selections).toEqual([[], ["file:Z.txt"]]);
      expect(bounds).toHaveBeenCalledTimes(items.length);
      expect(cancelled).toHaveBeenCalledOnce();
      if (end !== "unmount") {
        fireEvent.pointerDown(shell, press);
        release(45);
        expect(selections).toEqual([[], ["file:Z.txt"], []]);
      }
    },
  );

  it("leaves touch, right clicks, row gestures and keyboard commands alone", () => {
    const { shell, rows, selections, tick, select, open, context, key } = mount(view);
    fireEvent.pointerDown(shell, { ...press, pointerType: "touch", pointerId: 9 });
    fireEvent.pointerDown(shell, { ...press, button: 2, buttons: 2 });
    if (view === "list") fireEvent.pointerDown(screen.getByRole("button", { name: "名称" }), press);
    fireEvent.pointerDown(rows[0], press);
    expect(rows[0]).toHaveAttribute("draggable", "true");
    fireEvent.click(rows[0], { shiftKey: true, metaKey: true });
    fireEvent.doubleClick(rows[0]);
    fireEvent.contextMenu(rows[0]);
    fireEvent.keyDown(rows[0], { key: "Enter" });
    move(130);
    tick();
    expect(selections).toEqual([]);
    expect(select).toHaveBeenCalledWith(items[0], expect.objectContaining({ shiftKey: true, metaKey: true }));
    expect(open).toHaveBeenCalledWith(items[0]);
    expect(context).toHaveBeenCalledWith(expect.anything(), items[0]);
    expect(key).toHaveBeenCalledWith(expect.objectContaining({ key: "Enter" }));
  });
});
