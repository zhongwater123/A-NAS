import justifiedLayout from "justified-layout";

import type { PhotoAsset, PhotoMonth } from "./api";
import { dayKey, dayLabel, fullMonthLabel, momentOf } from "./model";

// Grid sizes are target row heights; the grid keeps every photo's aspect
// ratio, so rows come out a little taller or shorter.
export const minRowHeight = 96;
export const maxRowHeight = 340;
export const defaultRowHeight = 180;
export const tileGap = 4;
export const clampRowHeight = (value: number) => Math.round(Math.min(maxRowHeight, Math.max(minRowHeight, value)));

export const sizes = { month: 64, day: 44, heading: 52, divider: 92, more: 72, end: 64 };

export interface Box<T> {
  item: T;
  left: number;
  width: number;
  height: number;
}

// A pending upload shows in the grid before the photo service has it.
// A photo or video being uploaded, shown from the file itself.
export interface PendingPhoto {
  key: string;
  name: string;
  url: string;
  aspect: number;
  progress: number;
  state: "waiting" | "uploading" | "done" | "failed";
  error?: string;
  // lasting marks a file the library refused once it arrived, as one it
  // cannot read: sending it again fails the same way, so none is offered.
  lasting?: boolean;
  video?: boolean;
}

export type Entry =
  | {
      kind: "month";
      key: string;
      size: number;
      label: string;
      month: string;
      photos: number;
      videos: number;
      partial?: boolean;
    }
  | { kind: "day"; key: string; size: number; label: string; ids: string[]; partial?: boolean }
  | { kind: "heading"; key: string; size: number; label: string; detail?: string }
  | { kind: "divider"; key: string; size: number; label: string; title: string; text: string; group?: "text" }
  | { kind: "row"; key: string; size: number; label: string; boxes: Box<PhotoAsset>[] }
  | { kind: "pending"; key: string; size: number; label: string; boxes: Box<PendingPhoto>[] }
  | {
      kind: "placeholder";
      key: string;
      size: number;
      label: string;
      month: string;
      photos: number;
      failed: boolean;
      partial?: boolean;
    }
  | { kind: "more"; key: string; size: number; label: string }
  | { kind: "end"; key: string; size: number; label: string; text: string };

// Very wide panoramas and tall strips would make a row a sliver; their tiles
// crop a little instead.
const aspectOf = (width: number, height: number) =>
  width > 0 && height > 0 ? Math.min(3, Math.max(0.42, width / height)) : 1;
export const assetAspect = (asset: PhotoAsset) => aspectOf(asset.width, asset.height);

// justify lays items out in rows of about rowHeight that fill width.
export function justify<T>(
  items: T[],
  aspect: (item: T) => number,
  width: number,
  rowHeight: number,
): Array<{ height: number; boxes: Box<T>[] }> {
  if (!items.length || width <= 0) return [];
  const layout = justifiedLayout(items.map(aspect), {
    containerWidth: width,
    containerPadding: 0,
    boxSpacing: tileGap,
    targetRowHeight: rowHeight,
    targetRowHeightTolerance: 0.3,
  });
  const rows: Array<{ top: number; height: number; boxes: Box<T>[] }> = [];
  layout.boxes.forEach((box, index) => {
    const placed = { item: items[index], left: box.left, width: box.width, height: box.height };
    const last = rows.at(-1);
    if (last && Math.abs(last.top - box.top) < 1) last.boxes.push(placed);
    else rows.push({ top: box.top, height: box.height, boxes: [placed] });
  });
  return rows;
}

function rowEntries(assets: PhotoAsset[], width: number, rowHeight: number, label: string, keyPrefix: string): Entry[] {
  return justify(assets, assetAspect, width, rowHeight).map((row) => ({
    kind: "row",
    key: `${keyPrefix}:${row.boxes[0].item.id}`,
    size: Math.round(row.height) + tileGap,
    label,
    boxes: row.boxes,
  }));
}

// groupByDay keeps the order and starts a group when the local day changes.
export function groupByDay(assets: PhotoAsset[]) {
  const groups: Array<{ key: string; date: Date; assets: PhotoAsset[] }> = [];
  for (const asset of assets) {
    const date = momentOf(asset);
    const key = dayKey(date);
    const last = groups.at(-1);
    if (last?.key === key) last.assets.push(asset);
    else groups.push({ key, date, assets: [asset] });
  }
  return groups;
}

export interface MonthProgress {
  state: "loading" | "retry" | "restart";
  // The final instant of the raw published prefix, even if that row is hidden.
  through?: number;
  message?: string;
}
export interface MonthState {
  assets?: PhotoAsset[];
  // No progress marker means the entire month was read successfully.
  progress?: MonthProgress;
}

// estimateMonth guesses an unloaded month's height from its photo count, so
// the scrollbar and the scrubber are about right before it loads.
function estimateMonth(photos: number, width: number, rowHeight: number) {
  const perRow = Math.max(1, Math.floor((width + tileGap) / (rowHeight * 1.3 + tileGap)));
  const rows = Math.ceil(photos / perRow);
  const days = Math.min(photos, Math.max(1, Math.round(photos / 7)));
  return rows * (rowHeight + tileGap) + days * sizes.day;
}

type MonthProjection = (
  month: PhotoMonth,
  state: MonthState | undefined,
  width: number,
  rowHeight: number,
  now: Date,
) => Entry[];

function monthEntries(month: PhotoMonth, state: MonthState | undefined, width: number, rowHeight: number, now: Date) {
  const entries: Entry[] = [];
  const label = fullMonthLabel(month.month);
  const prefix = state?.assets;
  const partial = Boolean(state?.progress && prefix);
  const complete = Boolean(prefix && !state?.progress);
  const photos = complete && prefix ? prefix.length : month.photos;
  const videos = complete && prefix ? prefix.filter((asset) => asset.video).length : (month.videos ?? 0);
  if (complete && !photos) return [];
  entries.push({
    kind: "month",
    key: `month:${month.month}`,
    size: sizes.month,
    label,
    month: month.month,
    photos,
    videos,
    partial,
  });
  const bodyStart = entries.length;
  const through = state?.progress?.through;
  const openDay = through === undefined ? undefined : dayKey(new Date(through));
  for (const day of groupByDay(prefix ?? [])) {
    const dayName = dayLabel(day.date, now);
    // Months follow the device's time zone and days the browser's; the
    // month keeps keys unique should the two differ.
    entries.push({
      kind: "day",
      key: `day:${month.month}:${day.key}`,
      size: sizes.day,
      label: dayName,
      ids: day.assets.map((asset) => asset.id),
      partial: day.key === openDay,
    });
    entries.push(...rowEntries(day.assets, width, rowHeight, dayName, `row:${month.month}:${day.key}`));
  }
  if (!complete) {
    let occupied = 0;
    for (let i = bodyStart; i < entries.length; i++) occupied += entries[i].size;
    entries.push({
      kind: "placeholder",
      // The new tail starts lower than the original placeholder. A shared
      // key would anchor the viewer to the *end* of the appearing prefix.
      key: `${partial ? "tail" : "placeholder"}:${month.month}`,
      size: Math.max(sizes.more, Math.round(estimateMonth(month.photos, width, rowHeight)) - occupied),
      label,
      month: month.month,
      photos: month.photos,
      failed: state?.progress !== undefined && state.progress.state !== "loading",
      partial,
    });
  }
  return entries;
}

// A timeline instance reuses unchanged month layouts while another month loads.
// Geometry, date labels and the published month state all participate in the key.
export function createTimelineProjector() {
  let previous = new Map<string, { month: PhotoMonth; state: MonthState | undefined; entries: Entry[] }>();
  let geometry: string | undefined;
  return (
    months: PhotoMonth[],
    loaded: Map<string, MonthState>,
    pending: PendingPhoto[],
    width: number,
    rowHeight: number,
    now = new Date(),
  ) => {
    const key = `${width}:${rowHeight}:${dayKey(now)}`;
    const next = new Map<string, { month: PhotoMonth; state: MonthState | undefined; entries: Entry[] }>();
    const result = timelineEntries(months, loaded, pending, width, rowHeight, now, (month, state) => {
      const cached = geometry === key ? previous.get(month.month) : undefined;
      const entries =
        cached && cached.state === state && cached.month.photos === month.photos && cached.month.videos === month.videos
          ? cached.entries
          : monthEntries(month, state, width, rowHeight, now);
      next.set(month.month, { month, state, entries });
      return entries;
    });
    previous = next;
    geometry = key;
    return result;
  };
}

export function timelineEntries(
  months: PhotoMonth[],
  loaded: Map<string, MonthState>,
  pending: PendingPhoto[],
  width: number,
  rowHeight: number,
  now = new Date(),
  projectMonth: MonthProjection = monthEntries,
): Entry[] {
  const entries: Entry[] = [];
  if (pending.length) {
    const uploading = pending.filter((item) => item.state !== "done").length;
    entries.push({
      kind: "heading",
      key: "uploads",
      size: sizes.heading,
      label: "正在上传",
      detail: uploading ? `正在上传 ${uploading} 张` : "上传完成",
    });
    for (const row of justify(pending, (item) => item.aspect, width, rowHeight)) {
      entries.push({
        kind: "pending",
        key: `pending:${row.boxes[0].item.key}`,
        size: Math.round(row.height) + tileGap,
        label: "正在上传",
        boxes: row.boxes,
      });
    }
  }
  for (const month of months) {
    entries.push(...projectMonth(month, loaded.get(month.month), width, rowHeight, now));
  }
  return entries;
}

// A split starts a group of a list after at photos, such as the search
// results whose text holds the query, or the less related ones. group says
// what kind of group it starts, for its divider's look.
export interface Split {
  at: number;
  title: string;
  text: string;
  group?: "text";
}

// flatEntries lays out a list without dates, such as an album or search
// results; the footer supplies a key for its current pagination position. Photos
// after a split follow a divider in rows of their own, labelled with its
// title. A split waits until a photo after it is loaded; of splits at the
// same place, the last stands.
export function flatEntries(
  assets: PhotoAsset[],
  width: number,
  rowHeight: number,
  footer: string | undefined,
  end = "",
  splits: Split[] = [],
): Entry[] {
  const shown = splits
    .filter((split) => split.at < assets.length)
    .toSorted((a, b) => a.at - b.at)
    .filter((split, index, sorted) => sorted[index + 1]?.at !== split.at);
  const entries: Entry[] = [];
  let start = 0;
  let label = "";
  for (const split of shown) {
    entries.push(...rowEntries(assets.slice(start, split.at), width, rowHeight, label, "row"));
    entries.push({
      kind: "divider",
      key: `divider:${split.at}`,
      size: sizes.divider,
      label: "",
      title: split.title,
      text: split.text,
      group: split.group,
    });
    start = split.at;
    label = split.title;
  }
  entries.push(...rowEntries(assets.slice(start), width, rowHeight, label, "row"));
  if (footer) entries.push({ kind: "more", key: footer, size: sizes.more, label: "" });
  else if (end && assets.length) entries.push({ kind: "end", key: "end", size: sizes.end, label: "", text: end });
  return entries;
}
