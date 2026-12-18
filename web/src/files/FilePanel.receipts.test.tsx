import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { expect, it, vi } from "vitest";

import type { FileEntry, FileTransfer } from "../api.generated";
import { SharesProvider } from "../shares/SharesProvider";
import { entry, filesHandlers, folder, ownSpace, sharedSpace } from "../test/handlers/files";
import { trashItem } from "../test/handlers/trash";
import { apiError, http, server } from "../test/server";
import * as fileAPI from "./api";
import { onTrashed } from "./changes";
import { FilePanel } from "./FilePanel";

const sources = ["A.bin", "B.bin", "C.bin"].map((name) => entry(name, { spaceId: ownSpace.id }));
const [a, b, c] = sources;
const alternate = folder("另一个目录");
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const row = (name: string) => screen.findByRole("row", { name: (label) => label.includes(name) });

function setup(entries: FileEntry[], onList?: (spaceId: string, parentId: string) => void) {
  localStorage.clear();
  const user = userEvent.setup();
  server.use(
    ...filesHandlers({ spaces: [ownSpace, sharedSpace], entries, onList }),
    http.get("/api/v1/shares/unread", ({ response }) => response(200).json({ received: 0, sent: 0 })),
    http.get("/api/v1/shares/notifications", ({ response }) => response(200).json({ items: [] })),
  );
  const noop = () => undefined;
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
  return {
    user,
    selectAll: async () => {
      await user.click(await row(a.name));
      await user.keyboard("{Control>}a{/Control}");
    },
  };
}

it.each(["复制", "剪切"] as const)(
  "%s stops on an incomplete success receipt, checks without writing, then continues only the unissued suffix",
  async (mode) => {
    const entries = [...sources, alternate];
    const sent: Array<{ id: string; parentId: string }> = [];
    const trashed = vi.fn();
    const stop = onTrashed(trashed);
    const listed = vi.fn();
    const { user, selectAll } = setup(entries, listed);
    function write(id: string, body: FileTransfer) {
      sent.push({ id, parentId: body.parentId ?? "" });
      entries.push(entry(body.name, { id: `placed:${sent.length}`, spaceId: body.spaceId, parentId: body.parentId }));
      if (mode === "剪切")
        entries.splice(
          entries.findIndex((item) => item.id === id),
          1,
        );
      return entries.find((item) => item.id === `placed:${sent.length}`)!;
    }
    server.use(
      http.post("/api/v1/files/{fileId}/copies", async ({ params, request, response }) => {
        const item = write(params.fileId, await request.json());
        return params.fileId === b.id
          ? response.untyped(HttpResponse.json({}, { status: 201 }))
          : response(201).json(item);
      }),
      http.patch("/api/v1/files/{fileId}", async ({ params, request, response }) => {
        const item = write(params.fileId, await request.json());
        return params.fileId === b.id
          ? response.untyped(HttpResponse.json({}, { status: 200 }))
          : response(200).json(item);
      }),
    );

    try {
      await selectAll();
      await user.click(button(mode));
      await user.click(button(/共享空间 共享/));
      await row(alternate.name);
      await user.click(button("粘贴"));

      const notice = await screen.findByRole("alert", { name: "粘贴结果" });
      expect(notice).toHaveTextContent("已确认完成 1 项");
      expect(notice).toHaveTextContent("B.bin");
      expect(notice).toHaveTextContent("结果未确认");
      expect(sent.map(({ id }) => id)).toEqual([a.id, b.id]);
      expect(trashed).toHaveBeenCalledTimes(mode === "剪切" ? 1 : 0);
      expect(button("粘贴")).toBeDisabled();

      const checked = listed.mock.calls.length;
      await user.click(within(notice).getByRole("button", { name: "核对目标目录" }));
      await waitFor(() => expect(listed.mock.calls.length).toBeGreaterThan(checked));
      const resume = within(notice).getByRole("button", { name: "核对后继续剩余 1 项" });
      await waitFor(() => expect(resume).toBeEnabled());
      expect(sent.map(({ id }) => id)).toEqual([a.id, b.id]);
      await user.click(resume);
      await row(c.name);
      expect(sent.map(({ id }) => id)).toEqual([a.id, b.id, c.id]);
      expect(trashed).toHaveBeenCalledTimes(mode === "剪切" ? 2 : 0);

      await user.dblClick(await row(alternate.name));
      if (mode === "剪切") expect(button("粘贴")).toBeDisabled();
      else {
        await user.click(button("粘贴"));
        await row(c.name);
        expect(sent.filter(({ parentId }) => parentId === alternate.id).map(({ id }) => id)).toEqual([a.id, c.id]);
        expect(screen.queryByRole("row", { name: /B\.bin/ })).toBeNull();
      }
    } finally {
      stop();
    }
  },
);

it("reports only confirmed moves to the recycle bin and does not re-arm the batch on refresh", async () => {
  const entries = [...sources];
  const sent: string[] = [];
  const trashed = vi.fn();
  const stop = onTrashed(trashed);
  const { user, selectAll } = setup(entries);
  server.use(
    http.delete("/api/v1/files/{fileId}", ({ params, response }) => {
      sent.push(params.fileId);
      const removed = entries.splice(
        entries.findIndex((item) => item.id === params.fileId),
        1,
      )[0];
      return removed.id === b.id
        ? response.untyped(new HttpResponse(null, { status: 204 }))
        : response(200).json(trashItem(removed.name, { entryId: removed.id, spaceId: removed.spaceId }));
    }),
  );
  try {
    await selectAll();
    await user.click(button("删除"));
    const confirmation = screen.getByRole("alertdialog", { name: "移到回收站？" });
    await user.click(within(confirmation).getByRole("button", { name: "移到回收站" }));
    const notice = await screen.findByRole("alert", { name: "移到回收站结果" });
    expect(notice).toHaveTextContent("已确认移到回收站 1 项");
    expect(notice).toHaveTextContent("B.bin");
    expect(notice).toHaveTextContent("另有 1 项尚未发送");
    expect(sent).toEqual([a.id, b.id]);
    expect(trashed).toHaveBeenCalledTimes(1);
    await row(c.name);
    await user.click(button("刷新文件列表"));
    expect(await row(c.name)).toHaveAttribute("aria-selected", "false");
    expect(sent).toEqual([a.id, b.id]);
  } finally {
    stop();
  }
});

it("retires a rename after an interrupted success body and permits a new deliberate selection", async () => {
  const entries = [a];
  const started: string[] = [];
  const trashed = vi.fn();
  const stop = onTrashed(trashed);
  const { user } = setup(entries);
  server.use(
    http.patch("/api/v1/files/{fileId}", async ({ request, response }) => {
      const body = await request.json();
      started.push(body.name);
      entries[0] = { ...entries[0], name: body.name };
      return started.length === 1
        ? response.untyped(new HttpResponse('{"id":', { status: 200, headers: { "Content-Type": "application/json" } }))
        : response(200).json(entries[0]);
    }),
  );
  const rename = async (oldName: string, name: string) => {
    await user.click(await row(oldName));
    await user.click(button("重命名"));
    const dialog = screen.getByRole("form", { name: `重命名 ${oldName}` });
    await user.clear(within(dialog).getByLabelText("新名称"));
    await user.type(within(dialog).getByLabelText("新名称"), name);
    await user.click(within(dialog).getByRole("button", { name: "保存" }));
  };
  try {
    await rename(a.name, "确认前.bin");
    const notice = await screen.findByRole("alert", { name: "重命名结果" });
    expect(notice).toHaveTextContent("结果未确认");
    expect(notice).toHaveTextContent("确认前.bin");
    expect(screen.queryByRole("form", { name: /重命名/ })).toBeNull();
    expect(trashed).not.toHaveBeenCalled();
    await user.click(within(notice).getByRole("button", { name: "核对当前目录" }));
    expect(await row("确认前.bin")).toHaveAttribute("aria-selected", "false");
    expect(started).toEqual(["确认前.bin"]);
    await rename("确认前.bin", "另一次.bin");
    expect(await row("另一次.bin")).toBeVisible();
    expect(started).toEqual(["确认前.bin", "另一次.bin"]);
    expect(trashed).not.toHaveBeenCalled();
  } finally {
    stop();
  }
});

it("reports a definite copy refusal separately from an unreadable successful receipt", async () => {
  const { user } = setup([a, alternate]);
  const writes = vi.fn();
  server.use(
    http.post("/api/v1/files/{fileId}/copies", ({ response }) => {
      writes();
      return response(403).json(apiError("forbidden"));
    }),
  );
  await user.click(await row(a.name));
  await user.click(button("复制"));
  await user.click(button(/共享空间 共享/));
  await row(alternate.name);
  await user.click(button("粘贴"));
  const refusal = await screen.findByRole("alert");
  expect(refusal).toHaveTextContent("的本次请求被拒绝");
  expect(refusal).toHaveTextContent("没有权限");
  expect(within(refusal).getByRole("button", { name: "跳过" })).toBeVisible();
  expect(within(refusal).queryByRole("button", { name: "核对目标目录" })).toBeNull();
  expect(writes).toHaveBeenCalledTimes(1);
});

it("does not revive an old rename or receipt notice after leaving and reopening its folder", async () => {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const writes = vi.spyOn(fileAPI, "moveFile");
  const listed = vi.fn();
  const { user } = setup([a, alternate], listed);
  server.use(
    http.patch("/api/v1/files/{fileId}", async ({ response }) => {
      await held;
      return response.untyped(HttpResponse.json({}, { status: 200 }));
    }),
  );
  try {
    await user.click(await row(a.name));
    await user.click(button("重命名"));
    const form = screen.getByRole("form", { name: /重命名/ });
    await user.clear(within(form).getByLabelText("新名称"));
    await user.type(within(form).getByLabelText("新名称"), "待确认.bin");
    await user.click(within(form).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(writes).toHaveBeenCalledTimes(1));

    await user.click(button(/共享空间 共享/));
    await row(alternate.name);
    await user.click(button(/个人空间 owner/));
    await row(a.name);
    const readsBeforeReceipt = listed.mock.calls.length;
    await act(async () => {
      release();
      await Promise.allSettled([writes.mock.results[0]?.value]);
    });
    expect(screen.queryByRole("form", { name: /重命名/ })).toBeNull();
    expect(screen.queryByRole("alert", { name: "重命名结果" })).toBeNull();
    expect(listed.mock.calls).toHaveLength(readsBeforeReceipt);
    expect(writes).toHaveBeenCalledTimes(1);
  } finally {
    release();
    writes.mockRestore();
  }
});

it.each(["reopened", "other parent", "other space"] as const)(
  "refreshes only the affected listing after a valid delayed rename receipt (%s)",
  async (destination) => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const writes = vi.spyOn(fileAPI, "moveFile");
    const localFolder = { ...alternate, id: "folder:local", name: "个人子目录", spaceId: ownSpace.id };
    const marker = entry("在子目录.bin", { spaceId: ownSpace.id, parentId: localFolder.id });
    const entries = [a, alternate, localFolder, marker];
    const listed = vi.fn();
    const { user } = setup(entries, listed);
    server.use(
      http.patch("/api/v1/files/{fileId}", async ({ response }) => {
        await held;
        const renamed = { ...a, name: "待确认.bin" };
        entries[0] = renamed;
        return response(200).json(renamed);
      }),
    );
    try {
      await user.click(await row(a.name));
      await user.click(button("重命名"));
      const form = screen.getByRole("form", { name: /重命名/ });
      await user.clear(within(form).getByLabelText("新名称"));
      await user.type(within(form).getByLabelText("新名称"), "待确认.bin");
      await user.click(within(form).getByRole("button", { name: "保存" }));
      await waitFor(() => expect(writes).toHaveBeenCalledTimes(1));

      if (destination === "other parent") {
        await user.dblClick(await row(localFolder.name));
        await row(marker.name);
      } else {
        await user.click(button(/共享空间 共享/));
        await row(alternate.name);
        if (destination === "reopened") {
          await user.click(button(/个人空间 owner/));
          await row(a.name);
        }
      }
      const readsBeforeReceipt = listed.mock.calls.length;
      await act(async () => {
        release();
        await Promise.allSettled([writes.mock.results[0]?.value]);
      });
      expect(screen.queryByRole("form", { name: /重命名/ })).toBeNull();
      if (destination === "reopened") {
        await row("待确认.bin");
        expect(listed.mock.calls).toHaveLength(readsBeforeReceipt + 1);
        expect(listed.mock.calls.at(-1)).toEqual([ownSpace.id, ""]);
        expect(screen.queryByRole("row", { name: /A\.bin/ })).toBeNull();
      } else {
        await row(destination === "other parent" ? marker.name : alternate.name);
        expect(listed.mock.calls).toHaveLength(readsBeforeReceipt);
        expect(screen.queryByRole("row", { name: /待确认\.bin/ })).toBeNull();
      }
      expect(screen.queryByRole("alert", { name: "重命名结果" })).toBeNull();
      expect(writes).toHaveBeenCalledTimes(1);
    } finally {
      release();
      writes.mockRestore();
    }
  },
);

it("checks the target after a cross-space move refusal that may follow a completed copy", async () => {
  const entries = [a, c, alternate];
  const sent: string[] = [];
  const trashed = vi.fn();
  const stop = onTrashed(trashed);
  const { user, selectAll } = setup(entries);
  let unread = true;
  server.use(
    http.patch("/api/v1/files/{fileId}", async ({ params, request, response }) => {
      const { name } = await request.json();
      sent.push(params.fileId);
      const copy = entry(name, { id: `copied:${params.fileId}`, spaceId: sharedSpace.id });
      entries.push(copy);
      if (params.fileId === a.id) {
        server.use(
          http.get("/api/v1/spaces/{spaceId}/entries", ({ response }) =>
            unread ? response(403).json(apiError("forbidden")) : undefined,
          ),
        );
        return response(403).json(apiError("forbidden"));
      }
      return response(200).json(copy);
    }),
  );
  try {
    await selectAll();
    await user.click(button("剪切"));
    await user.click(button(/共享空间 共享/));
    await row(alternate.name);
    await user.click(button("粘贴"));

    const notice = (await screen.findByText(/目标目录可能已生成副本/)).closest('[role="alert"]') as HTMLElement;
    expect(notice).toHaveTextContent("已确认完成 0 项");
    expect(sent).toEqual([a.id]);
    expect(trashed).not.toHaveBeenCalled();
    await screen.findByRole("button", { name: "重试读取目录" });
    expect(within(notice).getByRole("button", { name: "核对后跳过此项" })).toBeDisabled();

    unread = false;
    await user.click(button("重试读取目录"));
    await row(a.name);
    expect(sent).toEqual([a.id]);
    await user.click(within(notice).getByRole("button", { name: "核对后跳过此项" }));
    await row(c.name);
    expect(sent).toEqual([a.id, c.id]);
    expect(trashed).toHaveBeenCalledTimes(1);
  } finally {
    stop();
  }
});
