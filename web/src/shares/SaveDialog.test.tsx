import { QueryClient } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { useState } from "react";
import { expect, it, vi } from "vitest";

import { filesHandlers, fileWrites, folder, ownSpace, sharedSpace } from "../test/handlers/files";
import { memberShare, saveJob, shareSaves } from "../test/handlers/shares";
import { apiError, http, server } from "../test/server";
import { SaveDialog } from "./SaveDialog";

const target = folder("收件箱", { id: "folder:inbox", spaceId: ownSpace.id });
const share = memberShare();

function open() {
  render(<SaveDialog share={share} entryIds={[share.entries[0].id]} onClose={vi.fn()} onSaved={vi.fn()} />);
  return within(screen.getByRole("dialog", { name: "保存到我的空间" }));
}

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

it("does not report an empty destination list after discovery fails, and retries in place by GET", async () => {
  let reads = 0;
  const saves = shareSaves([]);
  const writes = fileWrites();
  server.use(...filesHandlers(), ...writes.handlers, saves.handler);
  server.use(
    http.get("/api/v1/spaces", ({ response }) => {
      if (++reads === 1) return response.untyped(HttpResponse.json(apiError("unavailable"), { status: 503 }));
      return response(200).json({ items: [ownSpace] });
    }),
  );
  const dialog = open();
  const user = userEvent.setup();
  await dialog.findByRole("alert");
  expect(dialog.queryByText("没有可以写入的个人空间或共享文件夹")).not.toBeInTheDocument();
  expect(dialog.getByRole("button", { name: "保存到此文件夹" })).toBeDisabled();
  expect(dialog.getByRole("button", { name: "新建文件夹" })).toBeDisabled();
  await user.click(dialog.getByRole("button", { name: "重试读取目标空间" }));
  expect(await dialog.findByText("这里没有子文件夹")).toBeVisible();
  expect(reads).toBe(2);
  expect(saves.sent).toHaveLength(0);
  expect(writes.directories).toHaveLength(0);
});

it("holds save and mkdir for an unverified child, then retries only the selected destination by GET", async () => {
  const first = deferred();
  let childReads = 0;
  const saves = shareSaves([]);
  const writes = fileWrites();
  server.use(...filesHandlers({ spaces: [ownSpace] }), ...writes.handlers, saves.handler);
  server.use(
    http.get("/api/v1/spaces/{spaceId}/entries", async ({ query, response }) => {
      if (!(query.get("parentId") ?? "")) return response(200).json({ items: [target] });
      if (++childReads === 1) {
        await first.promise;
        return response.untyped(HttpResponse.json(apiError("unavailable"), { status: 503 }));
      }
      return response(200).json({ items: [] });
    }),
  );
  const dialog = open();
  const user = userEvent.setup();
  try {
    await user.click(await dialog.findByRole("button", { name: target.name }));
    await waitFor(() => expect(childReads).toBe(1));
    const save = dialog.getByRole("button", { name: "保存到此文件夹" });
    expect(save).toBeDisabled();
    expect(dialog.getByRole("button", { name: "新建文件夹" })).toBeDisabled();
    await act(() => first.release());
    await dialog.findByRole("alert");
    expect(save).toBeDisabled();
    expect(dialog.getByRole("button", { name: "新建文件夹" })).toBeDisabled();
    expect(dialog.getByRole("navigation", { name: "保存位置" })).toHaveTextContent(target.name);
    await user.click(dialog.getByRole("button", { name: "重试读取文件夹" }));
    await waitFor(() => expect(save).toBeEnabled());
    expect(childReads).toBe(2);
    expect(writes.directories).toHaveLength(0);
    expect(saves.sent).toHaveLength(0);
    await user.click(save);
    await waitFor(() => expect(saves.sent).toHaveLength(1));
    expect(saves.sent[0]).toMatchObject({
      entryIds: [share.entries[0].id],
      target: { rootId: ownSpace.id, parentId: target.id },
    });
  } finally {
    first.release();
  }
});

it("keeps the created folder selected but waits for its first successful listing before another write", async () => {
  const first = deferred();
  let childReads = 0;
  const saves = shareSaves([]);
  const writes = fileWrites();
  server.use(...filesHandlers({ spaces: [ownSpace] }), ...writes.handlers, saves.handler);
  server.use(
    http.get("/api/v1/spaces/{spaceId}/entries", async ({ query, response }) => {
      const parent = query.get("parentId") ?? "";
      if (!parent) return response(200).json({ items: [] });
      if (++childReads === 1) {
        await first.promise;
        return response(404).json(apiError("not_found"));
      }
      if (childReads === 2) return response.untyped(HttpResponse.json(apiError("unavailable"), { status: 503 }));
      return response(200).json({ items: [] });
    }),
  );
  const dialog = open();
  const user = userEvent.setup();
  try {
    await dialog.findByText("这里没有子文件夹");
    await user.click(dialog.getByRole("button", { name: "新建文件夹" }));
    await user.type(dialog.getByRole("textbox", { name: "新文件夹名称" }), "另存目录");
    await user.click(dialog.getByRole("button", { name: "创建" }));
    await waitFor(() => expect(childReads).toBe(1));
    expect(dialog.getByRole("navigation", { name: "保存位置" })).toHaveTextContent("另存目录");
    expect(dialog.getByRole("button", { name: "保存到此文件夹" })).toBeDisabled();
    expect(dialog.getByRole("button", { name: "新建文件夹" })).toBeDisabled();
    await act(() => first.release());
    await user.click(await dialog.findByRole("button", { name: "重试读取文件夹" }));
    await waitFor(() => expect(childReads).toBe(2));
    await dialog.findByRole("alert");
    expect(dialog.getByRole("button", { name: "保存到此文件夹" })).toBeDisabled();
    expect(dialog.getByRole("button", { name: "新建文件夹" })).toBeDisabled();
    expect(writes.directories).toHaveLength(1);
    expect(saves.sent).toHaveLength(0);
    await user.click(dialog.getByRole("button", { name: "重试读取文件夹" }));
    await waitFor(() => expect(dialog.getByRole("button", { name: "保存到此文件夹" })).toBeEnabled());
    expect(childReads).toBe(3);
    expect(saves.sent).toHaveLength(0);
  } finally {
    first.release();
  }
});

// A same-dialog discovery refresh is injected through the real TanStack
// observer; the normal UI exposes Retry only after a read has failed.
function watchDiscovery() {
  const cache = vi.spyOn(QueryClient.prototype, "getQueryCache");
  return {
    restore: () => cache.mockRestore(),
    refresh: () => {
      const queryKey = ["shares", "save-spaces"];
      const owner = cache.mock.contexts.find(
        (client) => client instanceof QueryClient && client.getQueryCache().find({ queryKey }),
      );
      if (!(owner instanceof QueryClient)) throw new Error("Missing mounted discovery query");
      return owner.refetchQueries({ queryKey, exact: true });
    },
  };
}

it("pins the chosen space and breadcrumb when a held discovery refresh reorders spaces", async () => {
  const delayed = deferred();
  const reads: string[] = [];
  const saves = shareSaves([]);
  const observer = watchDiscovery();
  let discoveryReads = 0;
  server.use(
    ...filesHandlers({
      entries: [target],
      onList: (spaceId, parentId) => reads.push(`${spaceId}/${parentId}`),
    }),
    saves.handler,
  );
  server.use(
    http.get("/api/v1/spaces", async ({ response }) => {
      if (++discoveryReads === 1) return response(200).json({ items: [ownSpace, sharedSpace] });
      await delayed.promise;
      return response(200).json({ items: [sharedSpace, ownSpace] });
    }),
  );
  const dialog = open();
  const user = userEvent.setup();
  try {
    await user.click(await dialog.findByRole("button", { name: target.name }));
    const save = dialog.getByRole("button", { name: "保存到此文件夹" });
    await waitFor(() => expect(save).toBeEnabled());
    let refresh!: Promise<void>;
    act(() => {
      refresh = observer.refresh();
    });
    await waitFor(() => expect(discoveryReads).toBe(2));
    expect(dialog.getByRole("navigation", { name: "保存位置" })).toHaveTextContent(target.name);
    await act(async () => {
      delayed.release();
      await refresh;
    });
    expect(dialog.getByRole("button", { name: "个人空间", pressed: true })).toBeVisible();
    expect(dialog.getByRole("navigation", { name: "保存位置" })).toHaveTextContent(target.name);
    await user.click(save);
    await waitFor(() => expect(saves.sent).toHaveLength(1));
    expect(saves.sent[0]).toMatchObject({ target: { rootId: ownSpace.id, parentId: target.id } });
    expect(reads.every((query) => query.startsWith(`${ownSpace.id}/`))).toBe(true);
  } finally {
    delayed.release();
    observer.restore();
  }
});

it("retires cached child proof on terminal discovery denial until rediscovery and a fresh exact child GET", async () => {
  const delayed = deferred();
  const observer = watchDiscovery();
  const saves = shareSaves([]);
  const writes = fileWrites();
  let discoveries = 0;
  let childReads = 0;
  server.use(...filesHandlers(), ...writes.handlers, saves.handler);
  server.use(
    http.get("/api/v1/spaces", ({ response }) => {
      discoveries += 1;
      if (discoveries === 2) return response.untyped(HttpResponse.json(apiError("forbidden"), { status: 403 }));
      if (discoveries === 3) return response.untyped(HttpResponse.json(apiError("unavailable"), { status: 503 }));
      if (discoveries === 4) return response(200).json({ items: [sharedSpace] });
      return response(200).json({ items: [ownSpace, sharedSpace] });
    }),
    http.get("/api/v1/spaces/{spaceId}/entries", async ({ query, params, response }) => {
      if (params.spaceId !== ownSpace.id) return response(200).json({ items: [] });
      if (!(query.get("parentId") ?? "")) return response(200).json({ items: [target] });
      if (++childReads === 2) await delayed.promise;
      return response(200).json({ items: [] });
    }),
  );
  const dialog = open();
  const user = userEvent.setup();
  try {
    await user.click(await dialog.findByRole("button", { name: target.name }));
    const save = dialog.getByRole("button", { name: "保存到此文件夹" });
    const mkdir = dialog.getByRole("button", { name: "新建文件夹" });
    await waitFor(() => expect(save).toBeEnabled());
    await act(() => observer.refresh());
    await dialog.findByRole("alert");
    expect(save).toBeDisabled();
    expect(mkdir).toBeDisabled();
    await user.click(dialog.getByRole("button", { name: "重试读取目标空间" }));
    await waitFor(() => expect(discoveries).toBe(3));
    expect(save).toBeDisabled();
    expect(mkdir).toBeDisabled();
    expect(childReads).toBe(1);
    await user.click(dialog.getByRole("button", { name: "重试读取目标空间" }));
    expect(await dialog.findByText("当前目标已不在可写空间列表中")).toBeVisible();
    expect(dialog.getByRole("button", { name: "共享空间", pressed: false })).toBeVisible();
    expect(save).toBeDisabled();
    expect(childReads).toBe(1);
    await user.click(dialog.getByRole("button", { name: "重试读取目标空间" }));
    await waitFor(() => expect(childReads).toBe(2));
    expect(save).toBeDisabled();
    expect(mkdir).toBeDisabled();
    expect(dialog.getByRole("navigation", { name: "保存位置" })).toHaveTextContent(target.name);
    expect(saves.sent).toHaveLength(0);
    expect(writes.directories).toHaveLength(0);
    await act(() => delayed.release());
    await waitFor(() => expect(save).toBeEnabled());
    expect(mkdir).toBeEnabled();
  } finally {
    delayed.release();
    observer.restore();
  }
});

it.each([true, false])(
  "requires the created directory name to match the submitted name (match: %s)",
  async (matches) => {
    const name = "归档甲";
    const draft = ` ${name} `;
    const sibling = folder("归档乙", { spaceId: ownSpace.id });
    const created = folder(name, { spaceId: ownSpace.id });
    const receipt = matches ? created : sibling;
    const child = deferred();
    const reads: string[] = [];
    const creates: string[] = [];
    const saves = shareSaves([]);
    server.use(...filesHandlers({ spaces: [ownSpace] }), saves.handler);
    server.use(
      http.get("/api/v1/spaces/{spaceId}/entries", async ({ query, response }) => {
        const parentId = query.get("parentId") ?? "";
        reads.push(parentId);
        if (!parentId) return response(200).json({ items: [sibling] });
        if (parentId === created.id) await child.promise;
        return response(200).json({ items: [] });
      }),
      http.post("/api/v1/spaces/{spaceId}/directories", async ({ request, response }) => {
        const body = await request.json();
        creates.push(body.name);
        return response(201).json(receipt);
      }),
    );
    const dialog = open();
    const user = userEvent.setup();
    const save = dialog.getByRole("button", { name: "保存到此文件夹" });
    const location = dialog.getByRole("navigation", { name: "保存位置" });
    try {
      await dialog.findByRole("button", { name: sibling.name });
      await user.click(dialog.getByRole("button", { name: "新建文件夹" }));
      await user.type(dialog.getByRole("textbox", { name: "新文件夹名称" }), draft);
      await user.click(dialog.getByRole("button", { name: "创建" }));
      await waitFor(() => expect(creates).toEqual([name]));
      if (matches) {
        await waitFor(() => expect(reads).toEqual(["", created.id]));
        expect(location).toHaveTextContent(created.name);
        expect(save).toBeDisabled();
        expect(saves.sent).toHaveLength(0);
        await act(() => child.release());
        await waitFor(() => expect(save).toBeEnabled());
        await user.click(save);
        await waitFor(() => expect(saves.sent).toHaveLength(1));
        expect(saves.sent[0].target).toEqual({ rootId: ownSpace.id, parentId: created.id });
      } else {
        await waitFor(() => expect(Boolean(dialog.queryByRole("alert")) || reads.includes(sibling.id)).toBe(true));
        expect(reads).toEqual([""]);
        await dialog.findByRole("alert");
        expect(location).not.toHaveTextContent(sibling.name);
        expect(location).not.toHaveTextContent(created.name);
        expect(dialog.getByRole("textbox", { name: "新文件夹名称" })).toHaveValue(draft);
        expect(save).toBeDisabled();
        expect(reads).toEqual([""]);
        expect(saves.sent).toHaveLength(0);
      }
      expect(creates).toEqual([name]);
    } finally {
      child.release();
    }
  },
);

it.each(["unexpected status", "wrong share", "empty job identity", "missing progress"] as const)(
  "does not announce or close for an unconfirmed save receipt: %s",
  async (fault) => {
    const sent: unknown[] = [];
    const onSaved = vi.fn();
    const job = saveJob({ shareId: share.id });
    server.use(...filesHandlers({ spaces: [ownSpace] }));
    server.use(
      http.get("/api/v1/spaces/{spaceId}/entries", ({ query, response }) =>
        response(200).json({ items: query.get("parentId") ? [] : [target] }),
      ),
      http.post("/api/v1/shares/{shareId}/save", async ({ request, response }) => {
        sent.push(await request.json());
        if (sent.length > 1) return response(202).json(job);
        if (fault === "unexpected status") return response.untyped(HttpResponse.json(job, { status: 200 }));
        if (fault === "missing progress")
          return response.untyped(HttpResponse.json({ ...job, completedIds: undefined }, { status: 202 }));
        return response(202).json({
          ...job,
          ...(fault === "wrong share" ? { shareId: "other-share" } : { id: "" }),
        });
      }),
    );
    render(<SaveDialog share={share} entryIds={[share.entries[0].id]} onClose={vi.fn()} onSaved={onSaved} />);
    const dialog = within(screen.getByRole("dialog", { name: "保存到我的空间" }));
    const user = userEvent.setup();
    await user.click(await dialog.findByRole("button", { name: target.name }));
    const save = dialog.getByRole("button", { name: "保存到此文件夹" });
    await waitFor(() => expect(save).toBeEnabled());
    await user.click(save);
    await waitFor(() => expect(Boolean(dialog.queryByRole("alert")) || onSaved.mock.calls.length > 0).toBe(true));
    expect(onSaved).not.toHaveBeenCalled();
    expect(sent).toHaveLength(1);
    expect(dialog.getByRole("alert")).toHaveTextContent("保存结果待确认");
    expect(dialog.getByRole("navigation", { name: "保存位置" })).toHaveTextContent(target.name);
    await waitFor(() => expect(save).toBeEnabled());
    await user.click(save);
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(sent).toEqual([sent[0], sent[0]]);
    expect(sent[0]).toMatchObject({
      requestId: expect.any(String),
      entryIds: [share.entries[0].id],
      target: { rootId: ownSpace.id, parentId: target.id },
    });
    expect(onSaved).toHaveBeenCalledWith(job, {
      spaceId: ownSpace.id,
      spaceKind: ownSpace.kind,
      folders: [{ id: target.id, name: target.name }],
    });
  },
);

it("does not steal a new-folder draft's keyboard focus when discovery adds an ordinary space", async () => {
  const delayed = deferred();
  const observer = watchDiscovery();
  const writes = fileWrites();
  const saves = shareSaves([]);
  const reads: string[] = [];
  let discoveries = 0;
  server.use(
    ...filesHandlers({ entries: [target], onList: (spaceId, parentId) => reads.push(`${spaceId}/${parentId}`) }),
    ...writes.handlers,
    saves.handler,
  );
  server.use(
    http.get("/api/v1/spaces", async ({ response }) => {
      if (++discoveries === 1) return response(200).json({ items: [ownSpace] });
      await delayed.promise;
      return response(200).json({ items: [ownSpace, sharedSpace] });
    }),
  );
  const dialog = open();
  const user = userEvent.setup();
  try {
    const first = await dialog.findByRole("button", { name: "个人空间", pressed: true });
    await waitFor(() => expect(first).toHaveFocus());
    await user.click(await dialog.findByRole("button", { name: target.name }));
    const mkdir = dialog.getByRole("button", { name: "新建文件夹" });
    await waitFor(() => expect(mkdir).toBeEnabled());
    await user.click(mkdir);
    const input = dialog.getByRole("textbox", { name: "新文件夹名称" });
    await user.type(input, "archive-");
    expect(input).toHaveFocus();
    let refresh!: Promise<void>;
    act(() => {
      refresh = observer.refresh();
    });
    await waitFor(() => expect(discoveries).toBe(2));
    await act(async () => {
      delayed.release();
      await refresh;
    });
    expect(await dialog.findByRole("button", { name: "共享空间", pressed: false })).toBeVisible();
    expect(dialog.getByRole("button", { name: "个人空间", pressed: true })).toBeVisible();
    expect(dialog.getByRole("navigation", { name: "保存位置" })).toHaveTextContent(target.name);
    await user.keyboard("2026");
    expect(input).toHaveFocus();
    expect(input).toHaveValue("archive-2026");
    expect(writes.directories).toHaveLength(0);
    expect(saves.sent).toHaveLength(0);
    expect(reads.every((query) => query.startsWith(`${ownSpace.id}/`))).toBe(true);
  } finally {
    delayed.release();
    observer.restore();
  }
});

it("recovers focus from a removed space control with the same discovery length without changing the chosen child", async () => {
  const observer = watchDiscovery();
  const delayed = deferred();
  const extra = { ...sharedSpace, id: "space:replacement" };
  const writes = fileWrites();
  const saves = shareSaves([]);
  let discoveries = 0;
  server.use(...filesHandlers({ entries: [target] }), ...writes.handlers, saves.handler);
  server.use(
    http.get("/api/v1/spaces", async ({ response }) => {
      if (++discoveries === 1) return response(200).json({ items: [ownSpace, sharedSpace] });
      await delayed.promise;
      return response(200).json({ items: [ownSpace, extra] });
    }),
  );
  const dialog = open();
  const user = userEvent.setup();
  try {
    await user.click(await dialog.findByRole("button", { name: target.name }));
    const first = dialog.getByRole("button", { name: "个人空间", pressed: true });
    const old = dialog.getByRole("button", { name: "共享空间", pressed: false });
    first.focus();
    await user.tab();
    expect(old).toHaveFocus();
    let refresh!: Promise<void>;
    act(() => {
      refresh = observer.refresh();
    });
    await waitFor(() => expect(discoveries).toBe(2));
    await act(async () => {
      delayed.release();
      await refresh;
    });
    await waitFor(() => expect(old).not.toBeInTheDocument());
    expect(dialog.getByRole("button", { name: "共享空间", pressed: false })).not.toBe(old);
    await waitFor(() => expect(first).toHaveFocus());
    expect(dialog.getByRole("navigation", { name: "保存位置" })).toHaveTextContent(target.name);
    expect(writes.directories).toHaveLength(0);
    expect(saves.sent).toHaveLength(0);
  } finally {
    delayed.release();
    observer.restore();
  }
});

it("does not reclaim deliberately moved focus outside the dialog on a later discovery update", async () => {
  const observer = watchDiscovery();
  const delayed = deferred();
  let discoveries = 0;
  const saves = shareSaves([]);
  const writes = fileWrites();
  server.use(...filesHandlers({ entries: [target] }), ...writes.handlers, saves.handler);
  server.use(
    http.get("/api/v1/spaces", async ({ response }) => {
      if (++discoveries === 1) return response(200).json({ items: [ownSpace] });
      await delayed.promise;
      return response(200).json({ items: [ownSpace, sharedSpace] });
    }),
  );
  render(
    <>
      <button type="button">其他窗口操作</button>
      <SaveDialog share={share} entryIds={[share.entries[0].id]} onClose={vi.fn()} onSaved={vi.fn()} />
    </>,
  );
  const dialog = within(screen.getByRole("dialog", { name: "保存到我的空间" }));
  const other = screen.getByRole("button", { name: "其他窗口操作" });
  try {
    const first = await dialog.findByRole("button", { name: "个人空间", pressed: true });
    await waitFor(() => expect(first).toHaveFocus());
    other.focus();
    expect(other).toHaveFocus();
    let refresh!: Promise<void>;
    act(() => {
      refresh = observer.refresh();
    });
    await waitFor(() => expect(discoveries).toBe(2));
    await act(async () => {
      delayed.release();
      await refresh;
    });
    expect(await dialog.findByRole("button", { name: "共享空间", pressed: false })).toBeVisible();
    expect(other).toHaveFocus();
    expect(writes.directories).toHaveLength(0);
    expect(saves.sent).toHaveLength(0);
  } finally {
    delayed.release();
    observer.restore();
  }
});

it.each(["opener", "inside"] as const)(
  "places late initial discovery focus only when appropriate (%s)",
  async (focus) => {
    const delayed = deferred();
    const writes = fileWrites();
    const saves = shareSaves([]);
    let discoveries = 0;
    server.use(...filesHandlers(), ...writes.handlers, saves.handler);
    server.use(
      http.get("/api/v1/spaces", async ({ response }) => {
        discoveries++;
        await delayed.promise;
        return response(200).json({ items: [ownSpace] });
      }),
    );
    function Harness() {
      const [show, setShow] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setShow(true)}>
            打开保存位置
          </button>
          {show && (
            <SaveDialog
              share={share}
              entryIds={[share.entries[0].id]}
              onClose={() => setShow(false)}
              onSaved={vi.fn()}
            />
          )}
        </>
      );
    }
    const user = userEvent.setup();
    render(<Harness />);
    try {
      const opener = screen.getByRole("button", { name: "打开保存位置" });
      await user.click(opener);
      const dialog = within(screen.getByRole("dialog", { name: "保存到我的空间" }));
      await waitFor(() => expect(discoveries).toBe(1));
      expect(dialog.queryByRole("button", { name: "个人空间" })).toBeNull();
      expect(opener).toHaveFocus();
      const close = dialog.getByRole("button", { name: "关闭保存位置" });
      if (focus === "inside") {
        await user.tab();
        expect(close).toHaveFocus();
      }
      await act(() => delayed.release());
      const first = await dialog.findByRole("button", { name: "个人空间", pressed: true });
      await waitFor(() => expect(focus === "opener" ? first : close).toHaveFocus());
      expect(writes.directories).toHaveLength(0);
      expect(saves.sent).toHaveLength(0);
    } finally {
      delayed.release();
    }
  },
);

it.each(["malformed", "lost", "unreadable"] as const)(
  "checks an applied %s mkdir's exact parent without replay or automatic selection",
  async (fault) => {
    const name = "归档目录";
    const created = folder(name, { id: "folder:actual-created", spaceId: ownSpace.id, parentId: target.id });
    const oldRead = deferred();
    const saves = shareSaves([]);
    const creates: Array<{ spaceId: string; parentId: string; name: string }> = [];
    const reads: string[] = [];
    const cache = vi.spyOn(QueryClient.prototype, "getQueryCache");
    let parentReads = 0;
    let staleSignal: AbortSignal | undefined;
    server.use(...filesHandlers({ spaces: [ownSpace] }), saves.handler);
    server.use(
      http.get("/api/v1/spaces/{spaceId}/entries", async ({ params, query, request, response }) => {
        const parentId = query.get("parentId") ?? "";
        reads.push(`${params.spaceId}/${parentId}`);
        if (!parentId) return response(200).json({ items: [target] });
        if (parentId === created.id) return response(200).json({ items: [] });
        expect(parentId).toBe(target.id);
        const attempt = ++parentReads;
        if (attempt === 1) return response(200).json({ items: [] });
        if (fault === "malformed" && attempt === 2) {
          staleSignal = request.signal;
          await oldRead.promise;
          return response(200).json({ items: [] });
        }
        if (attempt === (fault === "malformed" ? 3 : 2))
          return response.untyped(HttpResponse.json(apiError("unavailable"), { status: 503 }));
        return response(200).json({ items: creates.length ? [created] : [] });
      }),
      http.post("/api/v1/spaces/{spaceId}/directories", async ({ params, request, response }) => {
        const body = await request.json();
        creates.push({ spaceId: params.spaceId, parentId: body.parentId ?? "", name: body.name });
        if (fault === "malformed") return response.untyped(HttpResponse.json({}, { status: 201 }));
        if (fault === "unreadable")
          return response.untyped(
            new HttpResponse("not JSON", { status: 201, headers: { "Content-Type": "application/json" } }),
          );
        return response.untyped(HttpResponse.error());
      }),
    );
    const dialog = open();
    const user = userEvent.setup();
    try {
      await user.click(await dialog.findByRole("button", { name: target.name }));
      const mkdir = dialog.getByRole("button", { name: "新建文件夹" });
      await waitFor(() => expect(mkdir).toBeEnabled());
      await user.click(mkdir);
      const input = dialog.getByRole("textbox", { name: "新文件夹名称" });
      await user.type(input, name);
      if (fault === "malformed") {
        const queryKey = ["shares", "save-target", ownSpace.id, target.id, 0];
        const client = cache.mock.contexts.find(
          (owner) => owner instanceof QueryClient && owner.getQueryCache().find({ queryKey, exact: true }),
        );
        if (!(client instanceof QueryClient)) throw new Error("Missing mounted parent query");
        act(() => {
          void client.refetchQueries({ queryKey, exact: true });
        });
        await waitFor(() => expect(staleSignal).toBeDefined());
      }
      const create = dialog.getByRole("button", { name: "创建" });
      await user.click(create);
      expect(await dialog.findByText(/创建结果未确认/)).toBeVisible();
      await waitFor(() => expect(create).toBeDisabled());
      expect(input).toHaveValue(name);
      expect(dialog.getByRole("navigation", { name: "保存位置" })).toHaveTextContent(target.name);
      expect(dialog.queryByRole("button", { name })).toBeNull();
      expect(creates).toEqual([{ spaceId: ownSpace.id, parentId: target.id, name }]);
      expect(parentReads).toBe(fault === "malformed" ? 2 : 1);
      expect(saves.sent).toHaveLength(0);

      const check = dialog.getByRole("button", { name: "核对当前文件夹" });
      await user.click(check);
      await waitFor(() => expect(parentReads).toBe(fault === "malformed" ? 3 : 2));
      await waitFor(() => expect(check).toBeEnabled());
      expect(create).toBeDisabled();
      expect(dialog.getByRole("alert")).toHaveTextContent("创建结果未确认");
      if (fault === "malformed") {
        expect(staleSignal?.aborted).toBe(true);
        await act(() => oldRead.release());
      }
      expect(dialog.queryByRole("button", { name })).toBeNull();
      await user.click(check);
      await waitFor(() => expect(parentReads).toBe(fault === "malformed" ? 4 : 3));
      const actual = await dialog.findByRole("button", { name });
      await waitFor(() => expect(dialog.queryByRole("button", { name: "核对当前文件夹" })).toBeNull());
      expect(input).toHaveValue(name);
      expect(dialog.getByRole("navigation", { name: "保存位置" })).not.toHaveTextContent(name);
      expect(creates).toHaveLength(1);
      expect(saves.sent).toHaveLength(0);
      // Choosing the listed child is a separate deliberate action.
      await user.click(actual);
      await waitFor(() => expect(dialog.getByRole("button", { name: "保存到此文件夹" })).toBeEnabled());
      expect(dialog.getByRole("navigation", { name: "保存位置" })).toHaveTextContent(name);
      expect(reads.at(-1)).toBe(`${ownSpace.id}/${created.id}`);
      expect(creates).toHaveLength(1);
      expect(saves.sent).toHaveLength(0);
    } finally {
      oldRead.release();
      cache.mockRestore();
    }
  },
);

it("keeps an unconfirmed create associated only with its original parent across ordinary folder navigation", async () => {
  const other = folder("其他目录", { id: "folder:other", spaceId: ownSpace.id });
  const saves = shareSaves([]);
  const writes: string[] = [];
  server.use(...filesHandlers({ spaces: [ownSpace], entries: [target, other] }), saves.handler);
  server.use(
    http.post("/api/v1/spaces/{spaceId}/directories", async ({ request }) => {
      writes.push((await request.json()).parentId ?? "");
      return HttpResponse.error();
    }),
  );
  const dialog = open();
  const user = userEvent.setup();
  await user.click(await dialog.findByRole("button", { name: target.name }));
  await user.click(await dialog.findByRole("button", { name: "新建文件夹" }));
  await user.type(dialog.getByRole("textbox", { name: "新文件夹名称" }), "未确认目录");
  await user.click(dialog.getByRole("button", { name: "创建" }));
  expect(await dialog.findByText(/创建结果未确认/)).toBeVisible();
  const location = within(dialog.getByRole("navigation", { name: "保存位置" }));
  await user.click(location.getByRole("button", { name: "个人空间" }));
  await user.click(await dialog.findByRole("button", { name: other.name }));
  await waitFor(() => expect(dialog.getByRole("button", { name: "新建文件夹" })).toBeEnabled());
  expect(dialog.queryByRole("button", { name: "核对当前文件夹" })).toBeNull();
  await user.click(location.getByRole("button", { name: "个人空间" }));
  await user.click(await dialog.findByRole("button", { name: target.name }));
  expect(await dialog.findByRole("button", { name: "核对当前文件夹" })).toBeEnabled();
  expect(dialog.getByRole("button", { name: "新建文件夹" })).toBeDisabled();
  expect(writes).toEqual([target.id]);
  expect(saves.sent).toHaveLength(0);
});

it("keeps an ordinary definite mkdir name conflict editable without an unconfirmed creation guard", async () => {
  const saves = shareSaves([]);
  const writes: string[] = [];
  server.use(...filesHandlers({ spaces: [ownSpace], entries: [target] }), saves.handler);
  server.use(
    http.post("/api/v1/spaces/{spaceId}/directories", async ({ request, response }) => {
      writes.push((await request.json()).name);
      return response(409).json(apiError("name_conflict"));
    }),
  );
  const dialog = open();
  const user = userEvent.setup();
  await user.click(await dialog.findByRole("button", { name: target.name }));
  await user.click(await dialog.findByRole("button", { name: "新建文件夹" }));
  await user.type(dialog.getByRole("textbox", { name: "新文件夹名称" }), "已有名称");
  await user.click(dialog.getByRole("button", { name: "创建" }));
  const alert = await dialog.findByRole("alert");
  expect(alert).not.toHaveTextContent("创建结果未确认");
  expect(dialog.queryByRole("button", { name: "核对当前文件夹" })).toBeNull();
  expect(dialog.getByRole("textbox", { name: "新文件夹名称" })).toHaveValue("已有名称");
  expect(dialog.getByRole("button", { name: "创建" })).toBeEnabled();
  expect(writes).toEqual(["已有名称"]);
  expect(saves.sent).toHaveLength(0);
});
