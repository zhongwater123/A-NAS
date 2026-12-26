import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";

import App from "./App";
import type { Transfer } from "./api.generated";
import { deferred } from "./test/deferred";
import { download, entry, filesHandlers, sharedSpace } from "./test/handlers/files";
import { serveDesktop } from "./test/handlers/shell";
import { transfer, transfersHandlers } from "./test/handlers/transfers";
import { http, server } from "./test/server";
import { transferStore } from "./transfers/store";

afterEach(() => {
  transferStore.reset();
  vi.restoreAllMocks();
});

it("keeps newly prepared download visible when a pre-create desktop transfer read settles", async () => {
  const source = entry("合成归档.zip", { id: "file:ordinary-document", sizeBytes: 1024 });
  const other = transfer({
    id: "active-other",
    name: "已有下载.txt",
    state: "running",
    finishedAt: undefined,
    transferredBytes: 512,
  });
  const ticket = download(source.name, {
    id: "download-newly-created",
    location: { spaceId: sharedSpace.id, spaceKind: "shared", folders: [] },
    contentUrl: "/api/v1/transfers/download-newly-created/content",
    totalBytes: 1024,
  });
  let listed: Transfer[] = [other];
  let reads = 0;
  let staleSignal: AbortSignal | undefined;
  const held = deferred();
  const staleReceived = deferred();
  const staleReturned = deferred();
  const fresh = deferred();
  const freshReceived = deferred();
  const writes: string[][] = [];
  serveDesktop();
  server.use(
    ...filesHandlers({ spaces: [sharedSpace], entries: [source] }),
    ...transfersHandlers(() => listed).handlers,
  );
  server.use(
    http.get("/api/v1/transfers", async ({ request, response }) => {
      reads++;
      const captured = listed;
      if (reads === 2) {
        staleSignal = request.signal;
        staleReceived.resolve();
        await held.promise;
        staleReturned.resolve();
      } else if (reads >= 3) {
        freshReceived.resolve();
        await fresh.promise;
      }
      return response(200).json({ items: captured });
    }),
    http.post("/api/v1/transfers/downloads", async ({ request, response }) => {
      const { entryIds } = await request.json();
      writes.push(entryIds);
      listed = [other, ticket];
      return response(201).json(ticket);
    }),
  );
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  const user = userEvent.setup();
  try {
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "打开文件管理" }));
    const files = within(await screen.findByRole("dialog", { name: "文件管理" }));
    const row = await files.findByRole("row", { name: /合成归档.zip/ });
    await waitFor(() => expect(transferStore.getSnapshot().server).toContainEqual(other));
    // Desktop polls a running transfer even when the transfer window is closed.
    await staleReceived.promise;
    await user.dblClick(row);
    await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
    expect(writes).toEqual([[source.id]]);
    expect(click.mock.contexts[0]).toHaveProperty("href", expect.stringContaining(ticket.contentUrl!));
    expect(transferStore.getSnapshot().server.find((item) => item.id === ticket.id)).toMatchObject({
      state: "pending",
    });
    await act(async () => {
      held.resolve();
      await staleReturned.promise;
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    await user.click(screen.getByRole("button", { name: "打开传输中心" }));
    const center = within(await screen.findByRole("dialog", { name: "传输中心" }));
    expect(transferStore.getSnapshot().server.find((item) => item.id === ticket.id)).toMatchObject({
      state: "pending",
    });
    const current = await center.findByRole("article", { name: "下载 " + source.name });
    expect(current).toBeVisible();
    expect(within(current).getByRole("button", { name: "取消" })).toBeEnabled();
    expect(staleSignal?.aborted).toBe(true);
    await act(async () => {
      await freshReceived.promise;
      fresh.resolve();
    });
    expect(await center.findByRole("article", { name: "下载 " + source.name })).toBeVisible();
    expect(center.getByRole("article", { name: "下载 " + other.name })).toBeVisible();
    expect(writes).toHaveLength(1);
    expect(click).toHaveBeenCalledTimes(1);
  } finally {
    held.resolve();
    fresh.resolve();
  }
});

it("keeps both exact tickets when a second preparation cancels a poll before the first reaches the cache", async () => {
  const sources = [
    entry("归档甲.zip", { id: "file:first", sizeBytes: 1024 }),
    entry("归档乙.zip", { id: "file:second", sizeBytes: 1024 }),
  ];
  const other = transfer({ id: "active-other", name: "原传输.txt", state: "running", finishedAt: undefined });
  const tickets = sources.map((source, i) =>
    download(source.name, {
      id: `created-${i}`,
      location: { spaceId: sharedSpace.id, spaceKind: "shared", folders: [] },
      contentUrl: `/api/v1/transfers/created-${i}/content`,
      totalBytes: 1024,
    }),
  );
  let listed: Transfer[] = [other];
  let reads = 0;
  const held = [deferred(), deferred(), deferred()];
  const received = [deferred(), deferred(), deferred()];
  const signals: AbortSignal[] = [];
  const writes: string[][] = [];
  serveDesktop();
  server.use(
    ...filesHandlers({ spaces: [sharedSpace], entries: sources }),
    ...transfersHandlers(() => listed).handlers,
  );
  server.use(
    http.get("/api/v1/transfers", async ({ request, response }) => {
      const index = reads++ - 1;
      const captured = listed;
      if (index >= 0 && index < held.length) {
        signals[index] = request.signal;
        received[index].resolve();
        await held[index].promise;
      }
      return response(200).json({ items: captured });
    }),
    http.post("/api/v1/transfers/downloads", async ({ request, response }) => {
      const { entryIds } = await request.json();
      const ticket = tickets[sources.findIndex((source) => source.id === entryIds[0])];
      writes.push(entryIds);
      listed = [...listed, ticket];
      return response(201).json(ticket);
    }),
  );
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  const user = userEvent.setup();
  try {
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "打开文件管理" }));
    const files = within(await screen.findByRole("dialog", { name: "文件管理" }));
    const first = await files.findByRole("row", { name: /归档甲.zip/ });
    const second = await files.findByRole("row", { name: /归档乙.zip/ });
    await received[0].promise;
    await user.dblClick(first);
    await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
    expect(transferStore.getSnapshot().server.map((t) => t.id)).toContain(tickets[0].id);
    expect(signals[0]?.aborted).toBe(true);
    held[0].resolve();
    // The existing short poll begins and sees A, but is still held before B returns.
    await received[1].promise;
    await user.dblClick(second);
    await waitFor(() => expect(click).toHaveBeenCalledTimes(2));
    expect(writes).toEqual([[sources[0].id], [sources[1].id]]);
    expect(signals[1]?.aborted).toBe(true);
    expect(
      transferStore
        .getSnapshot()
        .server.map((t) => t.id)
        .toSorted(),
    ).toEqual([other.id, ...tickets.map((t) => t.id)].toSorted());
    await act(async () => {
      held[1].resolve();
      await received[2].promise;
    });
    await act(async () => {
      held[2].resolve();
    });
    await waitFor(() =>
      expect(
        transferStore
          .getSnapshot()
          .server.map((t) => t.id)
          .toSorted(),
      ).toEqual([other.id, ...tickets.map((t) => t.id)].toSorted()),
    );
    expect(click).toHaveBeenCalledTimes(2);
  } finally {
    for (const gate of held) gate.resolve();
  }
});
