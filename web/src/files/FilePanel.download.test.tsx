import { onlineManager } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { afterEach, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import { SharesProvider } from "../shares/SharesProvider";
import { session } from "../test/fixtures";
import { download, entry, filesHandlers, folder, ownSpace } from "../test/handlers/files";
import { apiError, http, server } from "../test/server";
import { transferStore } from "../transfers/store";
import { FilePanel } from "./FilePanel";

afterEach(() => {
  transferStore.reset();
  setSession();
  localStorage.clear();
  vi.restoreAllMocks();
});

function renderFiles() {
  const handoff = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  const user = userEvent.setup();
  render(
    <SharesProvider userId="user:owner" active={false} onOpen={vi.fn()}>
      <FilePanel
        userID="user:owner"
        onIntentHandled={vi.fn()}
        onOpenTransfers={vi.fn()}
        onOpenPhotos={vi.fn()}
        onOpenMedia={vi.fn()}
        onOpenMusic={vi.fn()}
      />
    </SharesProvider>,
  );
  return { handoff, user };
}

it("does not prepare the same download twice while waiting, without blocking other selections", async () => {
  const album = folder("相册", { id: "file:album", spaceId: ownSpace.id });
  const notes = entry("笔记.txt", { id: "file:notes", spaceId: ownSpace.id });
  const requests: string[][] = [];
  let release = () => {};
  const first = new Promise<void>((resolve) => {
    release = resolve;
  });
  server.use(
    ...filesHandlers({ spaces: [ownSpace], entries: [album, notes] }),
    http.get("/api/v1/shares/unread", ({ response }) => response(200).json({ received: 0, sent: 0 })),
    http.get("/api/v1/shares/notifications", ({ response }) => response(200).json({ items: [] })),
    http.get("/api/v1/transfers", ({ response }) => response(200).json({ items: [] })),
    http.post("/api/v1/transfers/downloads", async ({ request, response }) => {
      const { entryIds } = await request.json();
      requests.push(entryIds);
      const count = requests.length;
      if (count === 1) await first;
      return response(201).json(
        download(entryIds[0] === album.id ? "相册.zip" : notes.name, {
          id: `download-${count}`,
          contentUrl: `/api/v1/transfers/download-${count}/content`,
        }),
      );
    }),
  );
  const { handoff, user } = renderFiles();
  const row = await screen.findByRole("row", { name: /相册.*文件夹/ });
  await user.click(row);
  await user.click(screen.getByRole("button", { name: "打包下载" }));
  let showedPending = false;
  try {
    await waitFor(() => expect(requests).toEqual([[album.id]]));
    fireEvent.contextMenu(row, { clientX: 120, clientY: 160 });
    await user.click(
      within(await screen.findByRole("menu", { name: "文件操作" })).getByRole("menuitem", { name: /打包下载/ }),
    );
    await user.click(screen.getByRole("row", { name: /笔记.txt/ }));
    await user.click(screen.getByRole("button", { name: "下载" }));
    await waitFor(() => expect(requests).toContainEqual([notes.id]));
    await waitFor(() =>
      expect(handoff.mock.contexts).toContainEqual(expect.objectContaining({ download: notes.name })),
    );
    showedPending = Boolean(screen.queryByText(/正在准备 1 项下载…/));
    // A's first receipt is still pending after the independent B has
    // settled; the admission gate must not follow only the latest action.
    await user.click(row);
    await user.click(screen.getByRole("button", { name: "打包下载" }));
  } finally {
    release();
  }
  await waitFor(() =>
    expect(handoff.mock.contexts).toContainEqual(
      expect.objectContaining({ href: expect.stringContaining("/download-1/content") }),
    ),
  );
  expect(requests).toEqual([[album.id], [notes.id]]);
  expect(handoff).toHaveBeenCalledTimes(2);
  expect(showedPending).toBe(true);
  await waitFor(() => expect(screen.queryByText(/正在准备 .* 项下载/)).toBeNull());
  await user.click(row);
  await user.click(screen.getByRole("button", { name: "打包下载" }));
  await waitFor(() => expect(handoff).toHaveBeenCalledTimes(3));
  expect(requests).toEqual([[album.id], [notes.id], [album.id]]);
});

const unknownReceipt = "无法确认下载是否已准备好。请先在传输中心查看，再决定是否重试。";

it.each([
  [423, "数据卷当前不可用，请检查存储状态后重试"],
  [503, unknownReceipt],
  [408, unknownReceipt],
  [202, unknownReceipt],
  [201, unknownReceipt],
] as const)("resolves preparation status %s without a handoff or automatic repeat", async (status, feedback) => {
  const album = folder("相册", { id: "file:album", spaceId: ownSpace.id });
  let requests = 0;
  server.use(
    ...filesHandlers({ spaces: [ownSpace], entries: [album] }),
    http.get("/api/v1/shares/unread", ({ response }) => response(200).json({ received: 0, sent: 0 })),
    http.get("/api/v1/shares/notifications", ({ response }) => response(200).json({ items: [] })),
    http.get("/api/v1/transfers", ({ response }) => response(200).json({ items: [] })),
    http.post("/api/v1/transfers/downloads", ({ response }) => {
      if (++requests === 1) {
        if (status === 423) return response(423).json(apiError("volume_unavailable"));
        if (status === 202) return response.untyped(HttpResponse.json(download("相册.zip"), { status }));
        if (status === 201) return response.untyped(HttpResponse.json({ incomplete: true }, { status }));
        return response.untyped(HttpResponse.json(apiError("unavailable"), { status }));
      }
      return response(201).json(download("相册.zip"));
    }),
  );
  const { handoff, user } = renderFiles();
  await user.click(await screen.findByRole("row", { name: /相册.*文件夹/ }));
  const button = screen.getByRole("button", { name: "打包下载" });
  const wasOnline = onlineManager.isOnline();
  // The browser may report offline even while the NAS is still reachable.
  onlineManager.setOnline(false);
  try {
    await user.click(button);
    expect(await screen.findByText(feedback)).toBeTruthy();
    await waitFor(() => expect(screen.queryByText(/正在准备 .* 项下载/)).toBeNull());
    expect(requests).toBe(1);
    expect(handoff).not.toHaveBeenCalled();
    await user.click(button);
    await waitFor(() => expect(handoff).toHaveBeenCalledOnce());
    expect(requests).toBe(2);
  } finally {
    onlineManager.setOnline(wasOnline);
  }
});

it.each(["store reset", "session changed"] as const)("does not hand off an old receipt after %s", async (retired) => {
  const album = folder("相册", { id: "file:album", spaceId: ownSpace.id });
  let answer = () => {};
  let requested = 0;
  const first = new Promise<void>((resolve) => {
    answer = resolve;
  });
  server.use(
    ...filesHandlers({ spaces: [ownSpace], entries: [album] }),
    http.get("/api/v1/shares/unread", ({ response }) => response(200).json({ received: 0, sent: 0 })),
    http.get("/api/v1/shares/notifications", ({ response }) => response(200).json({ items: [] })),
    http.get("/api/v1/transfers", ({ response }) => response(200).json({ items: [] })),
    http.post("/api/v1/transfers/downloads", async ({ response }) => {
      requested++;
      await first;
      return response(201).json(download("相册.zip", { id: "download-retired" }));
    }),
  );
  setSession(session({}, { csrfToken: "old-session" }));
  const prepare = vi.spyOn(transferStore, "download");
  const { handoff, user } = renderFiles();
  await user.click(await screen.findByRole("row", { name: /相册.*文件夹/ }));
  await user.click(screen.getByRole("button", { name: "打包下载" }));
  try {
    await waitFor(() => expect(requested).toBe(1));
    expect(prepare).toHaveBeenCalledOnce();
    if (retired === "store reset") transferStore.reset();
    else setSession(session({}, { csrfToken: "new-session" }));
  } finally {
    answer();
  }

  await prepare.mock.results[0].value;
  expect(handoff).not.toHaveBeenCalled();
  expect(transferStore.getSnapshot().server).toEqual([]);
});

it("keeps the uncertain download notice when another download succeeds later", async () => {
  const album = folder("相册", { id: "file:album", spaceId: ownSpace.id });
  const notes = entry("笔记.txt", { id: "file:notes", spaceId: ownSpace.id });
  const requests: string[][] = [];
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  server.use(
    ...filesHandlers({ spaces: [ownSpace], entries: [album, notes] }),
    http.get("/api/v1/shares/unread", ({ response }) => response(200).json({ received: 0, sent: 0 })),
    http.get("/api/v1/shares/notifications", ({ response }) => response(200).json({ items: [] })),
    http.get("/api/v1/transfers", ({ response }) => response(200).json({ items: [] })),
    http.post("/api/v1/transfers/downloads", async ({ request, response }) => {
      const { entryIds } = await request.json();
      requests.push(entryIds);
      if (entryIds[0] === notes.id) {
        await held;
        return response(201).json(download(notes.name));
      }
      return response.untyped(HttpResponse.json(apiError("unavailable"), { status: 503 }));
    }),
  );
  const { handoff, user } = renderFiles();
  try {
    await user.click(await screen.findByRole("row", { name: /笔记.txt/ }));
    await user.click(screen.getByRole("button", { name: "下载" }));
    await waitFor(() => expect(requests).toEqual([[notes.id]]));
    await user.click(screen.getByRole("row", { name: /相册.*文件夹/ }));
    await user.click(screen.getByRole("button", { name: "打包下载" }));
    expect(await screen.findByText(unknownReceipt)).toBeVisible();
  } finally {
    release();
  }
  await waitFor(() => expect(handoff).toHaveBeenCalledOnce());
  await waitFor(() => expect(screen.queryByText(/正在准备 .* 项下载/)).toBeNull());
  expect(requests).toEqual([[notes.id], [album.id]]);
  expect(screen.getByText(unknownReceipt)).toBeVisible();
});

it("keeps earlier uncertainty after an explicit successful retry of the same selection", async () => {
  const album = folder("相册", { id: "file:album", spaceId: ownSpace.id });
  const requests: string[][] = [];
  server.use(
    ...filesHandlers({ spaces: [ownSpace], entries: [album] }),
    http.get("/api/v1/shares/unread", ({ response }) => response(200).json({ received: 0, sent: 0 })),
    http.get("/api/v1/shares/notifications", ({ response }) => response(200).json({ items: [] })),
    http.get("/api/v1/transfers", ({ response }) => response(200).json({ items: [] })),
    http.post("/api/v1/transfers/downloads", async ({ request, response }) => {
      const { entryIds } = await request.json();
      requests.push(entryIds);
      if (requests.length === 1) {
        return response.untyped(HttpResponse.json(apiError("unavailable"), { status: 503 }));
      }
      return response(201).json(download("相册.zip"));
    }),
  );
  const { handoff, user } = renderFiles();
  await user.click(await screen.findByRole("row", { name: /相册.*文件夹/ }));
  await user.click(screen.getByRole("button", { name: "打包下载" }));
  expect(await screen.findByText(unknownReceipt)).toBeVisible();
  expect(requests).toEqual([[album.id]]);
  await waitFor(() => expect(screen.queryByText(/正在准备 .* 项下载/)).toBeNull());
  await user.click(screen.getByRole("button", { name: "打包下载" }));
  await waitFor(() => expect(handoff).toHaveBeenCalledOnce());
  expect(requests).toEqual([[album.id], [album.id]]);
  expect(screen.getByText(unknownReceipt)).toBeVisible();
});
