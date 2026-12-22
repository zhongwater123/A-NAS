import { onlineManager } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { setSession } from "../api/client";
import type { RemovedEntry, Snapshot, SnapshotMatch, Space } from "../api.generated";
import { deferred } from "../test/deferred";
import { session } from "../test/fixtures";
import { backupHandlers, schedule } from "../test/handlers/backup";
import { filesHandlers } from "../test/handlers/files";
import { apiError, http, server } from "../test/server";
import { BackupCenter } from "./BackupCenter";

const owner = "user:find-reader";
const personal: Space = {
  id: "space:find-personal",
  kind: "private",
  name: "find-personal",
  ownerUserId: owner,
  createdAt: "2026-09-01T00:00:00Z",
};
const shared: Space = { id: "space:find-shared", kind: "shared", name: "find-shared", createdAt: personal.createdAt };
const spaces = [personal, shared];
const snapshots: Snapshot[] = spaces.map(({ id: spaceId }) => ({
  id: `snapshot:${spaceId}`,
  spaceId,
  name: "合成快照",
  origin: "scheduled",
  createdBy: owner,
  createdAt: "2026-12-10T00:00:00Z",
  fileCount: 2,
  sizeBytes: 2531,
}));
const searchPath = "/api/v1/spaces/{spaceId}/snapshot-search";
const removedPath = "/api/v1/spaces/{spaceId}/removed-entries";
const input = () => screen.getByRole("textbox", { name: "在快照中查找" });
const search = (q: string) => fireEvent.change(input(), { target: { value: q } });
const list = (items: SnapshotMatch[] | RemovedEntry[], truncated = false) => Response.json({ items, truncated });
const failed = (status: number) => Response.json(apiError("request_failed"), { status });

function match(shot: Snapshot, name: string, versions = 1): SnapshotMatch {
  return {
    path: `合成目录/${name}`,
    name,
    kind: "file",
    inSpace: false,
    versions: Array.from({ length: versions }, (_, i) => ({
      snapshotId: shot.id,
      snapshotName: shot.name,
      origin: shot.origin,
      createdAt: shot.createdAt,
      entryId: `entry:${shot.id}:${i}`,
      sizeBytes: 220 + i,
      modifiedAt: `2026-12-0${9 - i}T00:00:00Z`,
      snapshots: 1,
      oldestAt: shot.createdAt,
    })),
  };
}
function removed(shot: Snapshot, name: string, lastSeenAt: string): RemovedEntry {
  return {
    path: `合成目录/${name}`,
    name,
    kind: "file",
    fileCount: 1,
    sizeBytes: 220,
    snapshotId: shot.id,
    snapshotName: shot.name,
    origin: shot.origin,
    entryId: `entry:${shot.id}`,
    lastSeenAt,
  };
}

beforeEach(() => setSession(session({ id: owner, role: "member" }, { csrfToken: "find-test" })));
afterEach(() => setSession());

function serve() {
  // Only ordinary reads are served. Any unexpected write or download fails
  // the repository's shared MSW harness rather than touching a real file.
  server.use(
    ...filesHandlers({ spaces }),
    ...backupHandlers({ snapshots, schedules: spaces.map((space) => schedule(space)) }),
  );
}

async function enter() {
  const mounted = render(
    <section data-window-id="backup">
      <BackupCenter userId={owner} isAdmin={false} />
    </section>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "找回文件" }));
  return mounted;
}

describe("备份中心按空间读取", () => {
  it("publishes an actionable confirmed search result early, preserving expansion and retrying only failed spaces", async () => {
    serve();
    const privateMatch = match(snapshots[0], "个人合同.pdf", 4);
    const sharedMatch = match(snapshots[1], "合同");
    const other = deferred<Response>();
    const calls: string[] = [];
    server.use(
      http.get(searchPath, ({ params }) => {
        calls.push(params.spaceId);
        if (params.spaceId === personal.id) return list([privateMatch]);
        return calls.length <= 2 ? other.promise : list([sharedMatch, sharedMatch]);
      }),
    );

    await enter();
    try {
      search("合同");
      const more = await screen.findByRole("button", { name: "显示全部 4 个版本" });
      expect(screen.getByText("正在查找…")).toBeInTheDocument();
      expect(screen.queryByTitle(sharedMatch.path)).not.toBeInTheDocument();
      expect(screen.queryByText("没有找到“合同”")).not.toBeInTheDocument();
      const row = more.closest("li");
      if (!row) throw new Error("未找到合成文件");
      expect(within(row).getAllByRole("link", { name: "下载这个版本的 个人合同.pdf" })).toHaveLength(3);
      fireEvent.click(more);
      expect(within(row).getAllByRole("link", { name: "下载这个版本的 个人合同.pdf" })).toHaveLength(4);

      other.resolve(failed(503));
      await screen.findByText(/共享空间暂时无法查找/);
      fireEvent.click(screen.getByRole("button", { name: "重试查找" }));
      const first = await screen.findByTitle(sharedMatch.path);
      expect(screen.getAllByTitle(sharedMatch.path)).toHaveLength(1);
      expect(screen.getByTitle(privateMatch.path).compareDocumentPosition(first)).toBe(
        Node.DOCUMENT_POSITION_PRECEDING,
      );
      expect(within(row).getByRole("button", { name: "收起" })).toBeInTheDocument();
      expect(calls).toEqual([personal.id, shared.id, shared.id]);
    } finally {
      other.resolve(list([]));
    }
  });

  it("lists confirmed recent removals while comparison waits and orders new results by last-seen time", async () => {
    serve();
    const privateItem = removed(snapshots[0], "个人旧记录", "2026-12-09T00:00:00Z");
    const sharedItem = removed(snapshots[1], "共享旧记录", "2026-12-10T00:00:00Z");
    const other = deferred<Response>();
    const calls: string[] = [];
    server.use(
      http.get(removedPath, ({ params }) => {
        calls.push(params.spaceId);
        if (params.spaceId === personal.id) return list([privateItem]);
        return calls.length <= 2 ? other.promise : list([sharedItem]);
      }),
    );

    await enter();
    try {
      const stable = await screen.findByTitle(privateItem.path);
      expect(screen.getByText("正在比对快照与现在的空间…")).toBeInTheDocument();
      expect(screen.queryByText("快照里的文件都还在")).not.toBeInTheDocument();
      other.resolve(failed(503));
      await screen.findByText(/共享空间暂时无法比对/);
      fireEvent.click(screen.getByRole("button", { name: "重试比对" }));
      const fresh = await screen.findByTitle(sharedItem.path);
      expect(screen.getByTitle(privateItem.path)).toBe(stable);
      expect(stable.compareDocumentPosition(fresh)).toBe(Node.DOCUMENT_POSITION_PRECEDING);
      expect(calls).toEqual([personal.id, shared.id, shared.id]);
    } finally {
      other.resolve(list([]));
    }
  });

  it.each([401, 403, 404])("retires only the appropriate space metadata after HTTP %s", async (status) => {
    serve();
    const own = match(snapshots[0], "个人合同");
    const other = deferred<Response>();
    server.use(http.get(searchPath, ({ params }) => (params.spaceId === personal.id ? list([own]) : other.promise)));

    await enter();
    try {
      search("合同");
      await screen.findByTitle(own.path);
      other.resolve(failed(status));
      if (status === 401) {
        await screen.findByText("登录已过期，请重新登录。");
        expect(screen.queryByTitle(own.path)).not.toBeInTheDocument();
      } else {
        await screen.findByText(/共享空间当前不可读取/);
        expect(screen.getByTitle(own.path)).toBeInTheDocument();
      }
      expect(screen.queryByRole("button", { name: "重试查找" })).not.toBeInTheDocument();
      expect(screen.queryByText("没有找到“合同”")).not.toBeInTheDocument();
    } finally {
      other.resolve(list([]));
    }
  });

  it("retires old query and minimized-window reads, ignoring late replies before a fresh active-scope read", async () => {
    serve();
    const old = match(snapshots[0], "先前查找的文件");
    const fresh = match(snapshots[0], "新的查找文件");
    const late = match(snapshots[1], "过时的共享文件");
    const reads: Array<{
      id: string;
      text: string | null;
      signal: AbortSignal;
      reply: ReturnType<typeof deferred<Response>>;
    }> = [];
    server.use(
      http.get(searchPath, ({ params, query, request }) => {
        const reply = deferred<Response>();
        reads.push({ id: params.spaceId, text: query.get("q"), signal: request.signal, reply });
        if (params.spaceId === personal.id) return list([query.get("q") === "先前" ? old : fresh]);
        return reply.promise;
      }),
    );

    const { container } = await enter();
    const frame = container.firstElementChild;
    if (!frame) throw new Error("未找到合成窗口");
    try {
      search("先前");
      await screen.findByTitle(old.path);
      await waitFor(() => expect(reads).toHaveLength(2));
      const firstShared = reads.find(({ id }) => id === shared.id);
      if (!firstShared) throw new Error("未发起共享查找");

      search("新的");
      expect(screen.queryByTitle(old.path)).not.toBeInTheDocument();
      await screen.findByTitle(fresh.path);
      await waitFor(() => expect(reads).toHaveLength(4));
      expect(firstShared.signal.aborted).toBe(true);

      await act(async () => frame.setAttribute("hidden", ""));
      const secondShared = reads.find(({ id, text }) => id === shared.id && text === "新的");
      if (!secondShared) throw new Error("未发起替代查找");
      await waitFor(() => expect(secondShared.signal.aborted).toBe(true));
      await act(async () => {
        firstShared.reply.resolve(list([late]));
        secondShared.reply.resolve(list([late]));
      });

      await act(async () => frame.removeAttribute("hidden"));
      expect(await screen.findByTitle(fresh.path)).toBeInTheDocument();
      expect(input()).toHaveValue("新的");
      await waitFor(() => expect(reads).toHaveLength(6));
      expect(screen.queryByTitle(late.path)).not.toBeInTheDocument();
      expect(reads.slice(4).map(({ text }) => text)).toEqual(["新的", "新的"]);
    } finally {
      for (const request of reads) request.reply.resolve(list([]));
    }
  });

  it("retries only a locked space's comparison while the browser reports offline", async () => {
    serve();
    const privateItem = removed(snapshots[0], "个人旧记录", "2026-12-09T00:00:00Z");
    const sharedItem = removed(snapshots[1], "共享旧记录", "2026-12-10T00:00:00Z");
    const calls: string[] = [];
    let sharedLocked = true;
    server.use(
      http.get(removedPath, ({ params }) => {
        calls.push(params.spaceId);
        if (params.spaceId === personal.id) return list([privateItem]);
        if (sharedLocked) return Response.json(apiError("volume_unavailable"), { status: 423 });
        return list([sharedItem]);
      }),
    );

    const wasOnline = onlineManager.isOnline();
    act(() => onlineManager.setOnline(false));
    try {
      await enter();
      const stable = await screen.findByTitle(privateItem.path);
      await screen.findByText(/共享空间暂时无法比对/);
      expect(calls.toSorted()).toEqual([personal.id, shared.id].toSorted());
      sharedLocked = false;
      fireEvent.click(screen.getByRole("button", { name: "重试比对" }));
      expect(await screen.findByTitle(sharedItem.path)).toBeInTheDocument();
      expect(screen.getByTitle(privateItem.path)).toBe(stable);
      expect(screen.queryByText(/共享空间暂时无法比对/)).not.toBeInTheDocument();
      expect(calls.filter((id) => id === personal.id)).toHaveLength(1);
      expect(calls.filter((id) => id === shared.id)).toHaveLength(2);
    } finally {
      onlineManager.setOnline(wasOnline);
    }
  });

  it("cancels the old space's pending comparison when the range changes", async () => {
    serve();
    const stale = removed(snapshots[0], "旧范围记录", "2026-12-09T00:00:00Z");
    const reply = deferred<Response>();
    let personalSignal: AbortSignal | undefined;
    server.use(
      http.get(removedPath, ({ params, request }) => {
        if (params.spaceId !== personal.id) return list([]);
        personalSignal = request.signal;
        return reply.promise;
      }),
    );

    await enter();
    try {
      await waitFor(() => expect(personalSignal).toBeDefined());
      expect(personalSignal?.aborted).toBe(false);
      fireEvent.click(screen.getByRole("radio", { name: "共享空间" }));
      await waitFor(() => expect(personalSignal?.aborted).toBe(true));
      expect(await screen.findByText("快照里的文件都还在")).toBeInTheDocument();
      await act(async () => reply.resolve(list([stale])));
      expect(screen.queryByTitle(stale.path)).not.toBeInTheDocument();
    } finally {
      reply.resolve(list([]));
    }
  });

  it("reads a reachable NAS even when the browser reports offline, without reconnect refetch", async () => {
    serve();
    const own = match(snapshots[0], "局域网合同");
    const read: string[] = [];
    server.use(
      http.get(searchPath, ({ params }) => {
        read.push(params.spaceId);
        return list(params.spaceId === personal.id ? [own] : []);
      }),
    );

    await enter();
    const wasOnline = onlineManager.isOnline();
    try {
      act(() => onlineManager.setOnline(false));
      search("合同");
      expect(await screen.findByTitle(own.path)).toBeInTheDocument();
      await waitFor(() => expect(read).toEqual([personal.id, shared.id]));
      act(() => onlineManager.setOnline(true));
      expect(read).toEqual([personal.id, shared.id]);
    } finally {
      onlineManager.setOnline(wasOnline);
    }
  });
});

it("Chinese filename composition sends only the committed query to each space", async () => {
  serve();
  const calls: Array<{ spaceId: string; term: string | null }> = [];
  const final = match(snapshots[0], "合同.pdf");
  server.use(
    http.get(searchPath, ({ params, query }) => {
      const term = query.get("q");
      calls.push({ spaceId: params.spaceId, term });
      return list(term === "合同" && params.spaceId === personal.id ? [final] : []);
    }),
  );
  await enter();
  const field = input();
  fireEvent.compositionStart(field, { data: "" });
  fireEvent.change(field, { target: { value: "he" } });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 500));
  });
  fireEvent.change(field, { target: { value: "hetong" } });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 500));
  });
  fireEvent.compositionEnd(field, { data: "合同", target: { value: "合同" } });
  fireEvent.change(field, { target: { value: "合同" } });
  expect(await screen.findByTitle(final.path)).toBeVisible();
  await waitFor(() => expect(calls.filter((c) => c.term === "合同")).toHaveLength(2));
  expect(calls.map((c) => c.term)).toEqual(["合同", "合同"]);
});

it("discards interrupted composition on blur or range change and keeps ordinary search usable", async () => {
  serve();
  const calls: Array<{ spaceId: string; term: string | null }> = [];
  const privateMatch = match(snapshots[0], "原合同.pdf");
  const sharedMatch = match(snapshots[1], "共享合同.pdf");
  server.use(
    http.get(searchPath, ({ params, query }) => {
      const term = query.get("q");
      calls.push({ spaceId: params.spaceId, term });
      return list(term === "合同" ? [params.spaceId === personal.id ? privateMatch : sharedMatch] : []);
    }),
  );
  await enter();
  search("合同");
  expect(await screen.findByTitle(privateMatch.path)).toBeVisible();
  expect(await screen.findByTitle(sharedMatch.path)).toBeVisible();
  const field = input();
  fireEvent.compositionStart(field);
  fireEvent.change(field, { target: { value: "he" } });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 350));
  });
  expect(calls).toHaveLength(2);
  fireEvent.blur(field);
  expect(field).toHaveValue("合同");

  fireEvent.compositionStart(field);
  fireEvent.change(field, { target: { value: "hetong" } });
  fireEvent.click(screen.getByRole("radio", { name: "共享空间" }));
  expect(field).toHaveValue("合同");
  await waitFor(() => expect(calls).toHaveLength(3));
  expect(calls[2]).toEqual({ spaceId: shared.id, term: "合同" });
  expect(screen.queryByTitle(privateMatch.path)).toBeNull();
  fireEvent.compositionEnd(field, { data: "hetong" });
  fireEvent.input(field, { target: { value: "hetong" }, inputType: "insertCompositionText", isComposing: false });
  expect(field).toHaveValue("合同");
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 350));
  });
  expect(calls).toHaveLength(3);

  fireEvent.compositionStart(field);
  fireEvent.change(field, { target: { value: "new" } });
  fireEvent.click(screen.getByRole("button", { name: "清除" }));
  fireEvent.compositionEnd(field, { data: "new" });
  fireEvent.input(field, { target: { value: "new" }, inputType: "insertCompositionText", isComposing: false });
  expect(field).toHaveValue("");
  search("另一份");
  await waitFor(() => expect(calls).toHaveLength(4));
  expect(calls[3]).toEqual({ spaceId: shared.id, term: "另一份" });
});
