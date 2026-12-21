import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useRef } from "react";
import { afterEach, expect, it, vi } from "vitest";

import { SharesProvider } from "../shares/SharesProvider";
import { entry, filesHandlers, folder, sharedSpace } from "../test/handlers/files";
import { http, server } from "../test/server";
import { FileList } from "./FileList";
import { FilePanel } from "./FilePanel";
import { browserItem, type FileBrowserItem, type FileView } from "./model";
import * as preview from "./preview";
import { useDragReorder } from "./useDragReorder";
import type { FileOrder } from "./useFileOrder";

const noop = () => undefined;
const date = "2026-12-10T08:15:00Z";
const image = entry("Image.heic", { id: "file:image", modifiedAt: date });
const directory = folder("Archive", { modifiedAt: "" });
const originalOrder: FileOrder = { sortBy: "name", direction: "ascending", pinned: new Set<string>(), manual: [] };

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  localStorage.clear();
});

function Listing({
  items,
  order = originalOrder,
  view = "list",
}: {
  items: FileBrowserItem[];
  order?: FileOrder;
  view?: FileView;
}) {
  const shellRef = useRef<HTMLDivElement>(null);
  const dragProps = useDragReorder({ items, order, scope: "test-folder", enabled: false, save: noop });
  return (
    <FileList
      items={items}
      order={order}
      view={view}
      selectedIDs={new Set()}
      hasSpace
      loading={false}
      discoveringSpaces={false}
      readFailed={false}
      viewing={false}
      query=""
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

function countThumbnails() {
  const urls = vi.spyOn(preview, "fileVisualURL");
  return () => urls.mock.calls.filter(([, size]) => size === "thumbnail").length;
}

function thumbnail(element: HTMLElement) {
  return element.querySelector("img")!;
}

it.each(["list", "icons"] as const)("updates %s contents when an entry or pin changes", (view) => {
  const thumbnails = countThumbnails();
  const items = [image, directory, entry("Peer.bin")].map((file) => browserItem(file));
  const role = view === "list" ? "row" : "option";
  const ui = render(<Listing items={items} view={view} />);
  const original = screen.getByRole(role, { name: /Image\.heic/ });
  const oldThumbnail = thumbnail(original);
  fireEvent.error(oldThumbnail);
  expect(oldThumbnail).not.toBeVisible();
  expect(thumbnails()).toBe(1);

  // A fresh entry can keep its ID but change the title, date, size and
  // versioned thumbnail. The row/card itself should not be replaced.
  const renamed = browserItem({ ...image, name: "Saved.heic", modifiedAt: "2025-11-10T01:00:00Z", sizeBytes: 4096 });
  const fresh = [renamed, ...items.slice(1)];
  ui.rerender(<Listing items={fresh} view={view} />);
  const saved = screen.getByRole(role, { name: /Saved\.heic/ });
  expect(saved).toBe(original);
  expect(thumbnail(saved)).not.toBe(oldThumbnail);
  expect(thumbnail(saved)).toBeVisible();
  expect(thumbnail(saved).getAttribute("src")).toContain(encodeURIComponent(renamed.modifiedAt + ":4096"));
  expect(thumbnails()).toBe(2);
  if (view === "list") {
    expect(within(saved).getByText("4.0 KiB")).toBeVisible();
    expect(within(saved).getAllByRole("cell")[1]).not.toHaveTextContent("—");
  }

  const order = { ...originalOrder, pinned: new Set([directory.id]) };
  ui.rerender(<Listing items={fresh} view={view} order={order} />);
  expect(screen.getByRole(role, { name: /Archive/ }).querySelector('[aria-label="已置顶"]')).not.toBeNull();
  expect(thumbnails()).toBe(2);
});

it("updates a retained row's date after a time-zone change on the same local day", () => {
  const original = Intl.DateTimeFormat;
  let timeZone = "Etc/UTC";
  // The worker's native zone may not respond to process.env.TZ changes.
  vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function (locales, options) {
    return new original(locales, { ...options, timeZone });
  });
  const sameDay = new Date(2026, 11, 10, 8, 15);
  vi.setSystemTime(new Date(2026, 11, 10, 12));
  const thumbnails = countThumbnails();
  const items = [browserItem({ ...image, modifiedAt: sameDay.toISOString() }), browserItem(directory)];
  const ui = render(<Listing items={items} />);
  const row = screen.getByRole("row", { name: /Image\.heic/ });
  const label = () => within(row).getAllByRole("cell")[1].textContent;
  const options = { hour: "2-digit", minute: "2-digit" } as const;
  expect(label()).toBe(new original("zh-CN", { ...options, timeZone }).format(sameDay));

  timeZone = "Asia/Tokyo";
  ui.rerender(<Listing items={items} />);
  expect(label()).toBe(new original("zh-CN", { ...options, timeZone }).format(sameDay));
  expect(thumbnails()).toBe(1);
});

it.each(["list", "icons"] as const)(
  "selection and keyboard operate live without rebuilding %s thumbnail URLs",
  async (view) => {
    const peer = entry("Peer.bin");
    const child = entry("Child.bin", { parentId: directory.id });
    const entries = [image, directory, peer, child];
    const onList = vi.fn();
    server.use(
      ...filesHandlers({ spaces: [sharedSpace], entries, onList }),
      http.get("/api/v1/shares/unread", ({ response }) => response(200).json({ received: 0, sent: 0 })),
      http.get("/api/v1/shares/notifications", ({ response }) => response(200).json({ items: [] })),
    );
    const thumbnails = countThumbnails();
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
    await screen.findByRole("row", { name: /Image\.heic/ });
    if (view === "icons") {
      await user.click(screen.getByRole("button", { name: "查看" }));
      await user.click(screen.getByRole("button", { name: "图标视图" }));
    }
    const role = view === "list" ? "row" : "option";
    const item = (name: RegExp) => screen.getByRole(role, { name });
    const origin = item(/Image\.heic/);
    const thumbnailCount = thumbnails();
    expect(thumbnailCount).toBeGreaterThan(0);
    await user.click(origin);
    expect(origin).toHaveAttribute("aria-selected", "true");
    await user.keyboard("{Control>}a{/Control}");
    expect(item(/Peer\.bin/)).toHaveAttribute("aria-selected", "true");
    await user.keyboard("{Escape}");
    expect(origin).toHaveAttribute("aria-selected", "false");
    fireEvent.contextMenu(origin);
    expect(screen.getByRole("menu", { name: "文件操作" })).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(thumbnails()).toBe(thumbnailCount);

    await user.click(item(/Archive/));
    await user.keyboard("{Enter}");
    expect(await screen.findByRole(role, { name: /Child\.bin/ })).toHaveAttribute("aria-selected", "false");
    expect(screen.queryByRole(role, { name: /Image\.heic/ })).toBeNull();
    await user.click(screen.getByRole("button", { name: "向上一级" }));
    await screen.findByRole(role, { name: /Image\.heic/ });
    expect(item(/Archive/)).toHaveAttribute("aria-selected", "false");
    const renamed = { ...image, name: "Updated.heic", modifiedAt: "2025-11-10T01:00:00Z", sizeBytes: 4096 };
    entries.splice(0, 1, renamed);
    await user.click(screen.getByRole("button", { name: "刷新文件列表" }));
    expect(thumbnail(await screen.findByRole(role, { name: /Updated\.heic/ })).getAttribute("src")).toContain(
      encodeURIComponent(renamed.modifiedAt + ":4096"),
    );
    await waitFor(() =>
      expect(onList.mock.calls).toEqual([
        [sharedSpace.id, ""],
        [sharedSpace.id, directory.id],
        [sharedSpace.id, ""],
        [sharedSpace.id, ""],
      ]),
    );
  },
);
