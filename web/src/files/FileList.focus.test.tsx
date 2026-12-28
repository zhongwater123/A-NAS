import { act, render, screen, within } from "@testing-library/react";
import { createRef } from "react";
import { expect, it, vi } from "vitest";

import { FileList } from "./FileList";
import type { FileBrowserItem, FileView } from "./model";

const noop = () => undefined;
const items: FileBrowserItem[] = Array.from({ length: 500 }, (_, index) => ({
  id: `item:${index}`,
  name: `示例 ${index}`,
  kind: "file",
  type: "文本",
  detail: "",
  modifiedAt: "2026-12-10T08:15:00Z",
  sizeBytes: index,
}));

function mount(initial: FileBrowserItem[]) {
  const shellRef = createRef<HTMLDivElement>();
  const onSelect = vi.fn();
  const dragProps = vi.fn(() => ({
    draggable: false,
    onDragStart: noop,
    onDragOver: noop,
    onDrop: noop,
    onDragEnd: noop,
    onDragLeave: noop,
    "data-drop-target": undefined,
  }));
  const list = (rows: FileBrowserItem[], view: FileView = "list") => (
    <FileList
      view={view}
      items={rows}
      selectedIDs={new Set([initial[0].id])}
      order={{ sortBy: "name", direction: "ascending", pinned: new Set(), manual: [] }}
      loading={false}
      hasSpace
      discoveringSpaces={false}
      readFailed={false}
      query=""
      viewing={false}
      dragProps={dragProps}
      onSort={noop}
      onSelect={onSelect}
      onBoxSelect={noop}
      onOpen={noop}
      onContextMenu={noop}
      onClearQuery={noop}
      onKeyDown={noop}
      shellRef={shellRef}
    />
  );
  const { rerender } = render(list(initial));
  return {
    shell: shellRef.current!,
    dragProps,
    onSelect,
    update: (rows: FileBrowserItem[], view?: FileView) => rerender(list(rows, view)),
  };
}

const rows = () =>
  within(screen.getByRole("table", { name: "文件列表" }))
    .getAllByRole("row")
    .slice(1);
const tabStops = (elements: HTMLElement[]) => elements.filter((element) => element.tabIndex === 0);

it("moves the only row tab stop without rebuilding the directory or changing selection", () => {
  const { dragProps, onSelect } = mount(items);
  const entries = rows();
  expect(tabStops(entries)).toEqual([entries[0]]);
  expect(dragProps).toHaveBeenCalledTimes(items.length);
  dragProps.mockClear();
  for (const row of entries.slice(1, 11)) {
    act(() => row.focus());
    expect(row).toHaveFocus();
    expect(tabStops(entries)).toEqual([row]);
  }
  expect(entries.filter((row) => row.getAttribute("aria-selected") === "true")).toEqual([entries[0]]);
  expect(onSelect).not.toHaveBeenCalled();
  expect(dragProps).toHaveBeenCalledTimes(0);
});

it("keeps the tab stop by ID across reorders and returns focus to the shell when the row disappears", () => {
  const [first, second, third] = items;
  const { shell, update } = mount([first, second, third]);
  const focused = rows()[1];
  act(() => focused.focus());
  update([third, first, { ...second }]);
  expect(tabStops(rows())).toEqual([focused]);
  expect(focused).toHaveFocus();
  update([third, first]);
  expect(shell).toHaveFocus();
  expect(tabStops(rows())).toEqual([rows()[0]]);
  update([third, second, first]);
  expect(tabStops(rows())).toEqual([rows()[1]]);
  expect(shell).toHaveFocus();
});

it("follows the first row until a row actually takes focus", () => {
  const [first, second] = items;
  const { update } = mount([first, second]);
  update([second, first]);
  expect(rows().map((row) => row.tabIndex)).toEqual([0, -1]);
  update([]);
  expect(rows()).toHaveLength(0);
  update([first, second]);
  expect(rows().map((row) => row.tabIndex)).toEqual([0, -1]);
});

it("keeps icon buttons independently tabbable and remembers the last list row", () => {
  const pair = items.slice(0, 2);
  const { update } = mount(pair);
  act(() => rows()[1].focus());
  update(pair, "icons");
  const icons = within(screen.getByRole("listbox", { name: "文件图标" })).getAllByRole("option");
  act(() => icons[0].focus());
  expect(tabStops(icons)).toEqual(icons);
  update(pair);
  expect(tabStops(rows())).toEqual([rows()[1]]);
});
