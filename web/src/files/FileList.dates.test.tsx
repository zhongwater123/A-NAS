import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useRef } from "react";
import { afterEach, expect, it, vi } from "vitest";

import { SharesProvider } from "../shares/SharesProvider";
import { entry, filesHandlers, sharedSpace } from "../test/handlers/files";
import { http, server } from "../test/server";
import { FileList } from "./FileList";
import { FilePanel } from "./FilePanel";
import { browserItem, type FileView, formatFileDate } from "./model";
import { useDragReorder } from "./useDragReorder";
import type { FileOrder } from "./useFileOrder";

const beforeMidnight = new Date(2026, 11, 10, 23, 59);
const afterMidnight = new Date(2026, 11, 11, 0, 1);
const first = new Date(2026, 11, 10, 9, 15);
const second = new Date(2026, 11, 10, 22, 20);
const future = new Date(2026, 11, 11, 17, 35);
const old = new Date(2025, 1, 3, 12, 45);
const clockOptions = { hour: "2-digit", minute: "2-digit" } as const;
const clock = new Intl.DateTimeFormat("zh-CN", clockOptions);
const thisYear = new Intl.DateTimeFormat("zh-CN", { month: "2-digit", day: "2-digit", ...clockOptions });
const otherYear = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  ...clockOptions,
});

const present = [
  entry("first.bin", { modifiedAt: first.toISOString() }),
  entry("second.bin", { modifiedAt: second.toISOString() }),
  entry("future.bin", { modifiedAt: future.toISOString() }),
  entry("old.bin", { modifiedAt: old.toISOString() }),
];
const files = [
  ...present,
  entry("invalid.bin", { modifiedAt: "not a date" }),
  entry("missing.bin", { modifiedAt: "" }),
];
const order: FileOrder = { sortBy: "name", direction: "ascending", pinned: new Set<string>([]), manual: [] };
// These fixtures have a known space and may be waiting for its file listing.
const settledSpace = { hasSpace: true, discoveringSpaces: false, readFailed: false };
const noop = () => undefined;

function RenderList({
  view = "list",
  loading = false,
  picked = "",
  invalidDatesOnly = false,
}: {
  view?: FileView;
  loading?: boolean;
  picked?: string;
  invalidDatesOnly?: boolean;
}) {
  const items = (invalidDatesOnly ? files.slice(present.length) : files).map((file) => browserItem(file));
  const shellRef = useRef<HTMLDivElement>(null);
  const dragProps = useDragReorder({ items, order, scope: "date-fixture", enabled: false, save: noop });
  return (
    <FileList
      view={view}
      items={items}
      selectedIDs={new Set(picked ? [picked] : [])}
      order={order}
      loading={loading}
      {...settledSpace}
      query=""
      viewing={false}
      dragProps={dragProps}
      onSort={noop}
      onSelect={noop}
      onBoxSelect={noop}
      onOpen={noop}
      onContextMenu={noop}
      onClearQuery={noop}
      onKeyDown={noop}
      shellRef={shellRef}
    />
  );
}

const row = (name: string) =>
  within(screen.getByRole("table", { name: "文件列表" })).getByRole("row", { name: new RegExp(name) });
const dateCell = (name: string) => within(row(name)).getAllByRole("cell")[1].textContent;

function watchDateFormatters(onFirst?: () => void) {
  const original = Intl.DateTimeFormat;
  const create = vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function (locales, options) {
    const formatter = new original(locales, options);
    if (create.mock.calls.length === 1) onFirst?.();
    return formatter;
  });
  const count = () =>
    create.mock.calls.filter(
      ([locale, options]) => locale === "zh-CN" && options?.hour === "2-digit" && options.minute === "2-digit",
    ).length;
  return { create, count };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  localStorage.clear();
});

it("uses each of the three date formats at most once in a list render and renews them next render", () => {
  vi.setSystemTime(beforeMidnight);
  const { count, create } = watchDateFormatters();
  const view = render(<RenderList />);
  expect(dateCell("first.bin")).toBe(clock.format(first));
  expect(dateCell("second.bin")).toBe(clock.format(second));
  expect(dateCell("future.bin")).toBe(thisYear.format(future));
  expect(dateCell("old.bin")).toBe(otherYear.format(old));
  expect(dateCell("invalid.bin")).toBe("—");
  expect(dateCell("missing.bin")).toBe("—");
  expect(count()).toBe(3);

  create.mockClear();
  view.rerender(<RenderList picked={present[0].id} />);
  expect(row("first.bin")).toHaveAttribute("aria-selected", "true");
  expect(dateCell("first.bin")).toBe(clock.format(first));
  expect(count()).toBe(3);
});

it("uses one local day through a midnight boundary and refreshes it for the next render", () => {
  vi.setSystemTime(beforeMidnight);
  // Cross midnight after the first row chooses its format, not between tests.
  watchDateFormatters(() => vi.setSystemTime(afterMidnight));
  const view = render(<RenderList />);
  expect(dateCell("first.bin")).toBe(clock.format(first));
  expect(dateCell("second.bin")).toBe(clock.format(second));
  expect(dateCell("future.bin")).toBe(thisYear.format(future));

  view.rerender(<RenderList picked={present[1].id} />);
  expect(dateCell("first.bin")).toBe(thisYear.format(first));
  expect(dateCell("second.bin")).toBe(thisYear.format(second));
  expect(dateCell("future.bin")).toBe(clock.format(future));
  expect(dateCell("old.bin")).toBe(otherYear.format(old));
});

it("does not construct date formats for icons, loading, or a list without valid dates", () => {
  vi.setSystemTime(beforeMidnight);
  const { count } = watchDateFormatters();
  const view = render(<RenderList view="icons" />);
  expect(within(screen.getByRole("listbox", { name: "文件图标" })).getAllByRole("option")).toHaveLength(files.length);
  view.rerender(<RenderList loading />);
  expect(screen.getByRole("table", { name: "文件列表" })).toHaveAttribute("aria-busy", "true");
  expect(count()).toBe(0);
  view.rerender(<RenderList invalidDatesOnly />);
  expect(dateCell("invalid.bin")).toBe("—");
  expect(dateCell("missing.bin")).toBe("—");
  expect(count()).toBe(0);
});

it("keeps single-date formatting for local calendar date, future and invalid inputs", () => {
  vi.setSystemTime(beforeMidnight);
  expect(formatFileDate(first.toISOString())).toBe(clock.format(first));
  expect(formatFileDate(future.toISOString())).toBe(thisYear.format(future));
  expect(formatFileDate(old.toISOString())).toBe(otherYear.format(old));
  expect(formatFileDate("2035-01-01T10:47:00Z")).toBe(otherYear.format(new Date("2035-01-01T10:47:00Z")));
  const withOffset = "2026-12-11T01:24:00+08:00";
  const offsetDate = new Date(withOffset);
  expect(formatFileDate(withOffset)).toBe(
    (offsetDate.getDate() === beforeMidnight.getDate() ? clock : thisYear).format(offsetDate),
  );
  expect(formatFileDate("not a date")).toBe("—");
  expect(formatFileDate("")).toBe("—");
});

it("updates visible dates on real file-manager selection and search after midnight", async () => {
  vi.setSystemTime(beforeMidnight);
  server.use(
    ...filesHandlers({ spaces: [sharedSpace], entries: present }),
    http.get("/api/v1/shares/unread", ({ response }) => response(200).json({ received: 0, sent: 0 })),
    http.get("/api/v1/shares/notifications", ({ response }) => response(200).json({ items: [] })),
  );
  const user = userEvent.setup();
  render(
    <SharesProvider userId="user:owner" active={false} onOpen={noop}>
      <FilePanel
        userID="user:owner"
        onIntentHandled={noop}
        onOpenTransfers={noop}
        onOpenPhotos={noop}
        onOpenMedia={noop}
        onOpenMusic={noop}
      />
    </SharesProvider>,
  );
  await user.click(await screen.findByRole("row", { name: /first.bin/ }));
  expect(row("first.bin")).toHaveAttribute("aria-selected", "true");
  expect(dateCell("first.bin")).toBe(clock.format(first));
  expect(dateCell("future.bin")).toBe(thisYear.format(future));

  vi.setSystemTime(afterMidnight);
  const search = screen.getByLabelText("搜索当前目录");
  await user.type(search, "future");
  expect(screen.queryByRole("row", { name: /first.bin/ })).toBeNull();
  expect(dateCell("future.bin")).toBe(clock.format(future));
  await user.clear(search);
  expect(dateCell("first.bin")).toBe(thisYear.format(first));
  expect(row("first.bin")).toHaveAttribute("aria-selected", "true");
});
