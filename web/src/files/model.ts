import { errorText } from "../api/errorMessages";
import type { FileEntry, Space, Volume } from "../api.generated";
import { fileTypeLabel, isPDFPreviewable, isPreviewableImage, isTextPreviewable } from "../lib/fileTypes";
import { spaceLabel as kindLabel } from "../lib/spaces";
import { createDateFormatter } from "../lib/time";
import type { TransferLocation } from "../transfers/api";
import { FileOrder, FileSort, isPinned } from "./useFileOrder";

export type FileView = "list" | "icons";
export type FileResource = "photos" | "music" | "movies";
export type FileBrowserItem = {
  id: string;
  name: string;
  kind: "directory" | "file" | "resource";
  type: string;
  detail: string;
  modifiedAt: string;
  sizeBytes: number;
  entry?: FileEntry;
  resource?: FileResource;
};
export type FileClipboard = { entries: FileEntry[]; mode: "copy" | "move" };
export type FileFolder = { id: string; name: string };

// What VNAS never reads or acts on (assistant/webosControl.ts): another member's
// space open under a viewing grant is beyond what the assistant may read.
export const othersSpace = "他人的个人空间（只读查看）";

// The personal space's shortcuts to the apps that keep their own files: the
// photo library (the 图库投影 of CONTEXT.md), 音乐 and 影视中心. The window
// calls them 快捷方式, the word a family member knows for an icon that opens
// something else.
export const personalFileResources: FileBrowserItem[] = [
  {
    id: "resource:photos",
    name: "图库",
    kind: "resource",
    type: "快捷方式",
    detail: "在相册中打开",
    modifiedAt: "",
    sizeBytes: 0,
    resource: "photos",
  },
  {
    id: "resource:music",
    name: "音乐",
    kind: "resource",
    type: "快捷方式",
    detail: "在音乐中打开",
    modifiedAt: "",
    sizeBytes: 0,
    resource: "music",
  },
  {
    id: "resource:movies",
    name: "影视",
    kind: "resource",
    type: "快捷方式",
    detail: "在影视中心打开",
    modifiedAt: "",
    sizeBytes: 0,
    resource: "movies",
  },
];

// opens is how a file opens: "双击" with a mouse, "点按" on a touch screen.
export function browserItem(entry: FileEntry, opens: "双击" | "点按" = "双击"): FileBrowserItem {
  return {
    id: entry.id,
    name: entry.name,
    kind: entry.kind,
    type: entry.kind === "directory" ? "文件夹" : fileTypeLabel(entry.name),
    detail: entry.kind === "directory" ? "文件夹" : `${opens}${isViewable(entry.name) ? "预览" : "下载"}`,
    modifiedAt: entry.modifiedAt,
    sizeBytes: entry.sizeBytes,
    entry,
  };
}

// spaceLabel names a space in the tree and the breadcrumb; a viewed private
// space is named by its owner, the way they go by.
export function spaceLabel(space: Space, ownerName: string): string {
  return space.kind !== "shared" && space.viewing ? `只读查看 · ${ownerName}` : kindLabel(space);
}

// volumeUsage reads the data volume's usage; without capacity or free space
// it is unknown rather than full.
export function volumeUsage(volume?: Volume) {
  const capacityBytes = volume?.capacityBytes ?? 0;
  const known = capacityBytes > 0 && volume?.availableBytes !== undefined;
  const availableBytes = known ? Math.min(capacityBytes, Math.max(0, volume.availableBytes!)) : 0;
  const usedBytes = known ? capacityBytes - availableBytes : 0;
  const usedPercent = known ? Math.min(100, Math.round((usedBytes / capacityBytes) * 100)) : 0;
  return { known, capacityBytes, usedBytes, usedPercent };
}

export interface SelectionState {
  // Visible selected items and the current item from that selection.
  items: FileBrowserItem[];
  item?: FileBrowserItem;
  order: FileOrder;
  clipboard?: FileClipboard;
  spaceID: string;
  parentID: string;
  // Another member's space open read-only.
  viewing: boolean;
  loading: boolean;
  // An operation is running.
  busy: boolean;
}

// selectionCommands says which commands the selection allows; the toolbar and
// the context menu offer the same ones.
export function selectionCommands({
  items,
  item,
  order,
  clipboard,
  spaceID,
  parentID,
  viewing,
  loading,
  busy,
}: SelectionState) {
  const entries = items.flatMap((selected) => (selected.entry ? [selected.entry] : []));
  const onlyEntries = entries.length > 0 && entries.length === items.length;
  const folders = items.filter((selected) => selected.kind === "directory");
  const mutate = onlyEntries && !viewing && !busy;
  return {
    entries,
    folders,
    mutate,
    rename: mutate && entries.length === 1,
    // Snapshot versions are for the user's own spaces; viewing a member's is for browsing files.
    versions: entries.length === 1 && items.length === 1 && item?.entry?.kind === "file" && !viewing,
    pin: folders.length > 0 && folders.length === items.length && !loading && !busy,
    allPinned: folders.length > 0 && folders.every((folder) => isPinned(folder, order)),
    download: onlyEntries,
    // A folder or several items arrive as one ZIP archive.
    archive: entries.length > 1 || entries[0]?.kind === "directory",
    paste: Boolean(
      clipboard?.entries.length &&
        !viewing &&
        !busy &&
        !(
          clipboard.mode === "move" &&
          clipboard.entries.every((entry) => entry.spaceId === spaceID && (entry.parentId ?? "") === parentID)
        ),
    ),
  };
}

export type SelectionCommands = ReturnType<typeof selectionCommands>;

// sortedBy sorts by another column, or turns the direction around when the
// column is already the sort. Dates and sizes start with the newest and largest;
// manual order starts from what is shown.
export function sortedBy(order: FileOrder, sort: FileSort, shown: FileBrowserItem[]): FileOrder {
  return {
    ...order,
    sortBy: sort,
    direction:
      order.sortBy === sort
        ? order.direction === "ascending"
          ? "descending"
          : "ascending"
        : sort === "modifiedAt" || sort === "sizeBytes"
          ? "descending"
          : "ascending",
    manual: sort === "manual" && !order.manual.length ? shown.map((item) => item.id) : order.manual,
  };
}

// withPins pins the folders, or unpins them when all of them are pinned.
export function withPins(order: FileOrder, folders: FileBrowserItem[]): FileOrder {
  const pinned = new Set(order.pinned);
  const unpin = folders.every((item) => isPinned(item, order));
  for (const item of folders) {
    if (unpin) pinned.delete(item.id);
    else pinned.add(item.id);
  }
  return { ...order, pinned };
}

export function messageOf(error: unknown): string {
  return errorText(error);
}

const fileClockOptions = { hour: "2-digit", minute: "2-digit" } as const;
const fileThisYearOptions = { month: "2-digit", day: "2-digit", ...fileClockOptions } as const;
const fileOtherYearOptions = { year: "numeric", ...fileThisYearOptions } as const;

// All rows in this render use the same local day for choosing a layout.
export function createFileDateFormatter() {
  const format = createDateFormatter();
  let today: Date | undefined;
  return (value: string): string => {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "—";
    const now = (today ??= new Date());
    const sameYear = date.getFullYear() === now.getFullYear();
    if (sameYear && date.getMonth() === now.getMonth() && date.getDate() === now.getDate()) {
      return format(date, fileClockOptions);
    }
    return format(date, sameYear ? fileThisYearOptions : fileOtherYearOptions);
  };
}

export function formatFileDate(value: string): string {
  return createFileDateFormatter()(value);
}

// isViewable says whether the file manager's viewer can show a file.
export function isViewable(name: string): boolean {
  return isPreviewableImage(name) || isPDFPreviewable(name) || isTextPreviewable(name);
}

export function fileSortLabel(sort: FileSort): string {
  return { manual: "手动排序", name: "名称", modifiedAt: "修改时间", type: "类型", sizeBytes: "大小" }[sort];
}

// What the person answered to a paste's name conflicts; the wording and the
// names follow the uploads' (transfers/TransferCenter.tsx).
export type PasteConflictChoice = "skip" | "rename";

const nameEncoder = new TextEncoder();

// withSuffix puts suffix before a file's extension, or after a folder's whole
// name, and shortens the rest when that would pass the 255-byte limit, as the
// server does for uploads (internal/files/upload.go).
function withSuffix({ name, kind }: Pick<FileEntry, "name" | "kind">, suffix: string): string {
  const dot = kind === "file" ? name.lastIndexOf(".") : -1;
  const extension = dot > 0 ? name.slice(dot) : "";
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const tail = suffix + extension;
  // encodeInto stops at a complete character. If even the first character
  // cannot fit beside the extension, treat the entire name as a stem.
  const remaining = 255 - nameEncoder.encode(tail).length;
  if (remaining > 0) {
    const { read } = nameEncoder.encodeInto(stem, new Uint8Array(remaining));
    if (read) return stem.slice(0, read) + tail;
  }
  const { read } = nameEncoder.encodeInto(name, new Uint8Array(255 - nameEncoder.encode(suffix).length));
  return name.slice(0, read) + suffix;
}

// numberedFileName is the name that keeps both: the entry's own for 0, then
// "name (1).ext", "name (2).ext"…
export function numberedFileName(entry: Pick<FileEntry, "name" | "kind">, number: number): string {
  return number ? withSuffix(entry, ` (${number})`) : entry.name;
}

// duplicateFileName names a copy beside its original: "name - 副本.ext" for 0,
// then "name - 副本 (2).ext", "name - 副本 (3).ext"…
export function duplicateFileName(entry: Pick<FileEntry, "name" | "kind">, number: number): string {
  return withSuffix(entry, number ? ` - 副本 (${number + 1})` : " - 副本");
}

// Only an explicit receipt check must not fall back to a different location.
export type FileLocationIntent = TransferLocation & { receiptTarget?: true };
