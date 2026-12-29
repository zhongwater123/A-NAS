import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { FileEntry } from "../api.generated";
import { entry, folder, ownSpace, sharedSpace } from "../test/handlers/files";
import {
  browserItem,
  duplicateFileName,
  type FileBrowserItem,
  formatFileDate,
  numberedFileName,
  personalFileResources,
  type SelectionState,
  selectionCommands,
  sortedBy,
  spaceLabel,
  withPins,
} from "./model";
import {
  type FileOrder,
  fileOrderKey,
  type OrderableFile,
  reorderFiles,
  sortFiles,
  useFileOrder,
} from "./useFileOrder";

const order: FileOrder = { sortBy: "name", direction: "ascending", pinned: new Set(), manual: [] };
const manual = (ids: string[], pinned: string[] = []): FileOrder => ({
  ...order,
  sortBy: "manual",
  manual: ids,
  pinned: new Set(pinned),
});

const report = browserItem(entry("report.txt", { spaceId: ownSpace.id }));
const notes = browserItem(entry("notes.txt", { spaceId: ownSpace.id }));
const photos = browserItem(folder("photos", { spaceId: ownSpace.id }));
const music = browserItem(folder("music", { spaceId: ownSpace.id }));
const commands = (items: FileBrowserItem[], extra: Partial<SelectionState> = {}) =>
  selectionCommands({
    items,
    item: items.at(-1),
    order,
    spaceID: ownSpace.id,
    parentID: "",
    viewing: false,
    loading: false,
    busy: false,
    ...extra,
  });

describe("the commands a selection allows", () => {
  const all = { mutate: true, rename: true, versions: true, download: true };
  it.each<{ of: string; items: FileBrowserItem[]; state?: Partial<SelectionState>; allows: object }>([
    { of: "a file", items: [report], allows: { ...all, archive: false, pin: false } },
    { of: "files", items: [report, notes], allows: { ...all, rename: false, versions: false, archive: true } },
    {
      of: "a folder",
      items: [photos],
      allows: { ...all, versions: false, archive: true, pin: true, allPinned: false },
    },
    { of: "a file and a folder", items: [photos, report], allows: { mutate: true, pin: false } },
    {
      of: "a file and an app's shortcut",
      items: [report, personalFileResources[0]],
      allows: { mutate: false, rename: false, versions: false, download: false, entries: [report.entry] },
    },
    {
      of: "a file in another member's space",
      items: [report],
      state: { viewing: true },
      allows: { mutate: false, rename: false, versions: false, download: true },
    },
    { of: "a file during an operation", items: [report], state: { busy: true }, allows: { mutate: false } },
    { of: "a folder that is loading", items: [photos], state: { loading: true }, allows: { pin: false } },
    {
      of: "folders that are all pinned",
      items: [photos, music],
      state: { order: { ...order, pinned: new Set([photos.id, music.id]) } },
      allows: { pin: true, allPinned: true },
    },
  ])("$of", ({ items, state, allows }) => {
    expect(commands(items, state)).toMatchObject(allows);
  });

  it.each<{ what: string; mode?: "copy" | "move"; state?: Partial<SelectionState>; paste: boolean }>([
    { what: "nothing without a clipboard", paste: false },
    { what: "copies beside their originals", mode: "copy", paste: true },
    { what: "cut items not where they are", mode: "move", paste: false },
    { what: "cut items into another folder", mode: "move", state: { parentID: "folder:x" }, paste: true },
    { what: "cut items into another space", mode: "move", state: { spaceID: sharedSpace.id }, paste: true },
    { what: "nothing into another member's space", mode: "copy", state: { viewing: true }, paste: false },
    { what: "nothing during an operation", mode: "copy", state: { busy: true }, paste: false },
  ])("pastes $what", ({ mode, state, paste }) => {
    const clipboard = mode && { entries: [report.entry!], mode };
    expect(commands([], { clipboard, ...state }).paste).toBe(paste);
  });
});

describe("the order of a folder", () => {
  const listed = (id: string, kind: OrderableFile["kind"], day: number, type: string, sizeBytes: number) => ({
    id,
    name: id,
    kind,
    modifiedAt: `2026-10-0${day}T00:00:00Z`,
    type,
    sizeBytes,
  });
  const items = [
    listed("c.pdf", "file", 2, "PDF 文档", 20),
    listed("第10集", "directory", 1, "文件夹", 0),
    listed("a.txt", "file", 3, "文档", 30),
    listed("音乐", "resource", 9, "快捷方式", 0),
    listed("第2集", "directory", 2, "文件夹", 0),
    listed("b.jpg", "file", 4, "图片", 10),
  ];
  const ids = (by: Partial<FileOrder>, files = items) => sortFiles(files, { ...order, ...by }).map(({ id }) => id);

  it.each<{ by: string; order: Partial<FileOrder>; shown: string[] }>([
    { by: "name", order: {}, shown: ["第2集", "第10集", "音乐", "a.txt", "b.jpg", "c.pdf"] },
    {
      by: "name, last first",
      order: { direction: "descending" },
      shown: ["第10集", "第2集", "音乐", "c.pdf", "b.jpg", "a.txt"],
    },
    { by: "date", order: { sortBy: "modifiedAt" }, shown: ["第10集", "第2集", "音乐", "c.pdf", "a.txt", "b.jpg"] },
    { by: "type", order: { sortBy: "type" }, shown: ["第2集", "第10集", "音乐", "b.jpg", "a.txt", "c.pdf"] },
    { by: "size", order: { sortBy: "sizeBytes" }, shown: ["第2集", "第10集", "音乐", "b.jpg", "c.pdf", "a.txt"] },
    {
      by: "pinned folder, never by pinned file",
      order: { pinned: new Set(["第10集", "c.pdf", "gone"]) },
      shown: ["第10集", "第2集", "音乐", "a.txt", "b.jpg", "c.pdf"],
    },
    {
      by: "hand, then by name for what is new",
      order: manual(["gone", "b.jpg", "第10集"]),
      shown: ["b.jpg", "第10集", "第2集", "音乐", "a.txt", "c.pdf"],
    },
    {
      by: "hand below a pinned folder",
      order: manual(["b.jpg", "第2集", "第10集"], ["第10集"]),
      shown: ["第10集", "b.jpg", "第2集", "音乐", "a.txt", "c.pdf"],
    },
  ])("goes by $by", (row) => {
    expect(ids(row.order)).toEqual(row.shown);
  });

  it("moves items by hand among the pinned folders or among the rest", () => {
    const shown = [items[1], items[4], items[2]];
    const start = manual(["第10集", "第2集", "a.txt"]);
    expect(ids(reorderFiles(shown, start, "a.txt", "第10集"), shown)).toEqual(["a.txt", "第10集", "第2集"]);
    expect(ids(reorderFiles(shown, start, "第10集", "a.txt"), shown)).toEqual(["第2集", "a.txt", "第10集"]);
    const pinned = manual(["第10集", "第2集", "a.txt"], ["第2集"]);
    expect(reorderFiles(shown, pinned, "第10集", "第2集")).toBe(pinned);
    expect(reorderFiles(shown, start, "gone", "第10集")).toBe(start);
  });

  it("turns the direction around on the same column and starts dates and sizes with the largest", () => {
    expect(sortedBy(order, "name", [])).toMatchObject({ sortBy: "name", direction: "descending" });
    expect(sortedBy(order, "modifiedAt", [])).toMatchObject({ sortBy: "modifiedAt", direction: "descending" });
    expect(sortedBy(order, "sizeBytes", [])).toMatchObject({ direction: "descending" });
    expect(sortedBy(order, "type", [])).toMatchObject({ direction: "ascending" });
  });

  it("starts a manual order from what is shown and keeps one already made", () => {
    expect(sortedBy(order, "manual", [notes, report]).manual).toEqual([notes.id, report.id]);
    const made = { ...order, manual: [report.id] };
    expect(sortedBy(made, "manual", [notes, report]).manual).toEqual([report.id]);
  });

  it("pins folders, and unpins them once all are pinned", () => {
    const one = withPins(order, [photos]);
    expect(one.pinned).toEqual(new Set([photos.id]));
    const both = withPins(one, [photos, music]);
    expect(both.pinned).toEqual(new Set([photos.id, music.id]));
    expect(withPins(both, [photos, music]).pinned).toEqual(new Set());
  });
});

describe("the saved order", () => {
  const open = (user = "u1", space = "s1", parent = "") => renderHook(() => useFileOrder(user, space, parent)).result;
  beforeEach(() => {
    localStorage.clear();
    return () => void vi.restoreAllMocks();
  });

  it("is kept per member, space and folder", () => {
    const saved = manual(["b", "c", "a"], ["b"]);
    const { result, rerender } = renderHook((scope) => useFileOrder(...scope), {
      initialProps: ["u1", "s1", ""] as [string, string, string],
    });
    act(() => result.current.save(saved));
    for (const other of [
      ["u2", "s1", ""],
      ["u1", "s2", ""],
      ["u1", "s1", "a"],
    ] as [string, string, string][]) {
      rerender(other);
      expect(result.current.order).toEqual(order);
    }
    expect(open().current.order).toEqual(saved);
  });

  it("is the usual one when the browser holds something else, and lasts with the window if it cannot save", () => {
    for (const stored of ["not JSON", '{"sortBy":"manual","direction":"ascending","pinned":{},"manual":[]}']) {
      localStorage.setItem(fileOrderKey("u1", "s1", ""), stored);
      expect(open().current.order).toEqual(order);
    }
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota");
    });
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    const kept = open();
    expect(kept.current.order).toEqual(order);
    act(() => kept.current.save(manual(["b"])));
    expect(kept.current.order).toEqual(manual(["b"]));
    expect(kept.current.storageError).toBe("浏览器无法保存排序偏好；本次打开期间仍然有效。");
  });
});

describe("file manager labels", () => {
  it("names a viewed space by its owner", () => {
    const viewed = { ...ownSpace, viewing: { grantId: "g", expiresAt: "" } };
    expect(spaceLabel(ownSpace, "林")).toBe("个人空间");
    expect(spaceLabel(viewed, "林")).toBe("只读查看 · 林");
    expect(spaceLabel({ ...viewed, kind: "shared" }, "林")).toBe("共享空间");
  });

  it("shortens a date by how near it is", () => {
    vi.setSystemTime(new Date(2026, 11, 10, 23, 59));
    const label = (year: number, month: number, day: number) =>
      formatFileDate(new Date(year, month - 1, day, 9, 15).toISOString());
    expect(label(2026, 12, 10)).toBe("09:15");
    expect(label(2026, 12, 11)).toBe("12/11 09:15");
    expect(label(2026, 11, 10)).toBe("11/10 09:15");
    expect(label(2025, 12, 10)).toBe("2025/12/10 09:15");
    expect(formatFileDate("not a date")).toBe("—");
    vi.useRealTimers();
  });

  // A name is at most 255 bytes, and 长 takes three of them.
  const long = "长".repeat(83);
  it.each<{ name: string; kind?: FileEntry["kind"]; number: number; copy: string; numbered: string }>([
    { name: "report.txt", number: 0, copy: "report - 副本.txt", numbered: "report.txt" },
    { name: "archive.tar.gz", number: 1, copy: "archive.tar - 副本 (2).gz", numbered: "archive.tar (1).gz" },
    { name: ".env", number: 1, copy: ".env - 副本 (2)", numbered: ".env (1)" },
    { name: "notes", number: 2, copy: "notes - 副本 (3)", numbered: "notes (2)" },
    { name: "v1.2", kind: "directory", number: 1, copy: "v1.2 - 副本 (2)", numbered: "v1.2 (1)" },
    {
      name: `${long}.txt`,
      number: 1,
      copy: `${"长".repeat(79)} - 副本 (2).txt`,
      numbered: `${"长".repeat(82)} (1).txt`,
    },
    // The extension leaves no room for the number, so it is shortened too.
    {
      name: `a.${"x".repeat(253)}`,
      number: 1,
      copy: `a.${"x".repeat(240)} - 副本 (2)`,
      numbered: `a.${"x".repeat(249)} (1)`,
    },
  ])("names a copy of $name before its extension", ({ name, kind = "file", number, copy, numbered }) => {
    expect(duplicateFileName({ name, kind }, number)).toBe(copy);
    expect(numberedFileName({ name, kind }, number)).toBe(numbered);
  });
});
