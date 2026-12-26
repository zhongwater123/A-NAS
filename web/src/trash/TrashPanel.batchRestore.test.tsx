import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { expect, it } from "vitest";

import { onRestored } from "../files/changes";
import { filesHandlers, ownSpace, sharedSpace } from "../test/handlers/files";
import { restoredAs, trashHandlers, trashItem } from "../test/handlers/trash";
import { apiError, http, server } from "../test/server";
import { TrashPanel } from "./TrashPanel";

it.each([
  "accepted",
  "wrong-id",
  "lost-applied",
  "lost-unapplied",
  "missing-applied",
  "wrong-conflict-status",
] as const)("stops ordinary file/directory batch after an unconfirmed %s receipt", async (kind) => {
  const now = Date.now();
  const first = trashItem("先恢复.txt", { spaceId: ownSpace.id, deletedAt: new Date(now - 1000).toISOString() });
  const middle = trashItem("中间文件夹", {
    spaceId: sharedSpace.id,
    kind: "directory",
    deletedAt: new Date(now - 2000).toISOString(),
  });
  const last = trashItem("尚未恢复.txt", { spaceId: ownSpace.id, deletedAt: new Date(now - 3000).toISOString() });
  const original = [first, middle, last];
  let listed = [...original];
  const posts: string[] = [];
  let reads = 0;
  const events: string[] = [];
  const stop = onRestored((spaceId) => events.push(spaceId));
  server.use(...filesHandlers({ spaces: [ownSpace, sharedSpace] }), ...trashHandlers(() => listed).handlers);
  server.use(
    http.get("/api/v1/trash", ({ response }) => {
      reads++;
      return response(200).json({ items: listed });
    }),
    http.post("/api/v1/trash/{trashId}/restore", ({ params, response }) => {
      const id = params.trashId;
      posts.push(id);
      const item = original.find((entry) => entry.id === id)!;
      if (item === middle) {
        if (kind === "accepted")
          return response.untyped(HttpResponse.json(restoredAs(middle, middle.name), { status: 202 }));
        if (kind === "wrong-id") return response(200).json(restoredAs(middle, middle.name, { id: "other:receipt" }));
        if (kind === "lost-applied" || kind === "missing-applied") listed = listed.filter((entry) => entry !== middle);
        if (kind === "missing-applied") return response(404).json(apiError("not_found"));
        if (kind === "wrong-conflict-status")
          return response.untyped(HttpResponse.json(apiError("name_conflict"), { status: 503 }));
        return response.untyped(HttpResponse.error());
      }
      listed = listed.filter((entry) => entry !== item);
      return response(200).json(restoredAs(item, item.name));
    }),
  );
  try {
    const user = userEvent.setup();
    render(
      <TrashPanel
        workspace={false}
        userId="user:owner"
        onShowInFiles={() => undefined}
        onOpenWorkspace={() => undefined}
      />,
    );
    await user.click(await screen.findByRole("checkbox", { name: "全选" }));
    await user.click(
      within(screen.getByRole("toolbar", { name: "所选项目的操作" })).getByRole("button", { name: "恢复" }),
    );
    const summary = await screen.findByText(/已恢复 \d 项/);
    expect(posts).toEqual([first.id, middle.id]);
    expect(summary).toHaveTextContent("已恢复 1 项");
    expect(summary).toHaveTextContent("“中间文件夹”的恢复结果未确认");
    expect(summary).toHaveTextContent("另有 1 项未尝试");
    await waitFor(() => expect(reads).toBe(2));
    expect(events).toEqual([ownSpace.id]);
    await waitFor(() => expect(screen.queryByRole("button", { name: `恢复 ${first.name}` })).toBeNull());
    expect(screen.getByRole("checkbox", { name: `选择 ${last.name}` })).toBeChecked();
    if (kind === "lost-applied" || kind === "missing-applied")
      await waitFor(() => expect(screen.queryByRole("button", { name: `恢复 ${middle.name}` })).toBeNull());
    else expect(screen.getByRole("checkbox", { name: `选择 ${middle.name}` })).not.toBeChecked();
    expect(posts).toEqual([first.id, middle.id]);
  } finally {
    stop();
  }
});

it("announces each confirmed ordinary file or directory restore exactly once", async () => {
  const now = Date.now();
  const items = [
    trashItem("文件甲.txt", { spaceId: ownSpace.id, deletedAt: new Date(now - 1000).toISOString() }),
    trashItem("文件夹乙", {
      spaceId: sharedSpace.id,
      kind: "directory",
      deletedAt: new Date(now - 2000).toISOString(),
    }),
    trashItem("文件丙.txt", { spaceId: ownSpace.id, deletedAt: new Date(now - 3000).toISOString() }),
  ];
  const events: string[] = [];
  const stop = onRestored((spaceId) => events.push(spaceId));
  const backend = trashHandlers(() => items);
  server.use(...filesHandlers({ spaces: [ownSpace, sharedSpace] }), ...backend.handlers);
  try {
    const user = userEvent.setup();
    render(
      <TrashPanel
        workspace={false}
        userId="user:owner"
        onShowInFiles={() => undefined}
        onOpenWorkspace={() => undefined}
      />,
    );
    await user.click(await screen.findByRole("checkbox", { name: "全选" }));
    await user.click(
      within(screen.getByRole("toolbar", { name: "所选项目的操作" })).getByRole("button", { name: "恢复" }),
    );
    expect(await screen.findByText("已恢复 3 项")).toBeVisible();
    expect(backend.restores.map((item) => item.trashId)).toEqual(items.map((item) => item.id));
    expect(events).toEqual(items.map((item) => item.spaceId));
    expect(backend.purged).toEqual([]);
  } finally {
    stop();
  }
});

it("keeps a previously unresolved conflict and the untouched suffix selected without reopening the question", async () => {
  const now = Date.now();
  const items = [
    trashItem("需决定.txt", { deletedAt: new Date(now - 1000).toISOString() }),
    trashItem("未知.txt", { deletedAt: new Date(now - 2000).toISOString() }),
    trashItem("仍未处理.txt", { deletedAt: new Date(now - 3000).toISOString() }),
  ];
  const posts: string[] = [];
  const events: string[] = [];
  let reads = 0;
  const stop = onRestored((spaceId) => events.push(spaceId));
  server.use(...filesHandlers({ spaces: [sharedSpace] }), ...trashHandlers(() => items).handlers);
  server.use(
    http.get("/api/v1/trash", ({ response }) => {
      reads++;
      return response(200).json({ items });
    }),
    http.post("/api/v1/trash/{trashId}/restore", ({ params, response }) => {
      posts.push(params.trashId);
      if (params.trashId === items[0].id) return response(409).json(apiError("name_conflict"));
      return response.untyped(HttpResponse.error());
    }),
  );
  try {
    const user = userEvent.setup();
    render(
      <TrashPanel
        workspace={false}
        userId="user:owner"
        onShowInFiles={() => undefined}
        onOpenWorkspace={() => undefined}
      />,
    );
    await user.click(await screen.findByRole("checkbox", { name: "全选" }));
    await user.click(
      within(screen.getByRole("toolbar", { name: "所选项目的操作" })).getByRole("button", { name: "恢复" }),
    );
    const summary = await screen.findByText(/尚无已确认恢复的项目/);
    expect(summary).toHaveTextContent("“未知.txt”的恢复结果未确认");
    expect(summary).toHaveTextContent("另有 1 项未尝试");
    expect(summary).toHaveTextContent("另有 1 项同名冲突未处理");
    await waitFor(() => expect(reads).toBe(2));
    expect(screen.queryByRole("dialog", { name: "同名项目" })).toBeNull();
    expect(screen.getByRole("checkbox", { name: "选择 需决定.txt" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "选择 仍未处理.txt" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "选择 未知.txt" })).not.toBeChecked();
    expect(posts).toEqual([items[0].id, items[1].id]);
    expect(events).toEqual([]);
  } finally {
    stop();
  }
});

it("retains the existing result for an exact request-invalid refusal before admission", async () => {
  const now = Date.now();
  const items = [
    trashItem("拒绝.txt", { deletedAt: new Date(now - 1000).toISOString() }),
    trashItem("继续.txt", { deletedAt: new Date(now - 2000).toISOString() }),
  ];
  const requests: string[] = [];
  const events: string[] = [];
  const stop = onRestored((spaceId) => events.push(spaceId));
  server.use(...filesHandlers({ spaces: [sharedSpace] }), ...trashHandlers(() => items).handlers);
  server.use(
    http.post("/api/v1/trash/{trashId}/restore", ({ params, response }) => {
      requests.push(params.trashId);
      if (params.trashId === items[0].id) return response(400).json(apiError("invalid_request"));
      return response(200).json(restoredAs(items[1], items[1].name));
    }),
  );
  try {
    const user = userEvent.setup();
    render(
      <TrashPanel
        workspace={false}
        userId="user:owner"
        onShowInFiles={() => undefined}
        onOpenWorkspace={() => undefined}
      />,
    );
    await user.click(await screen.findByRole("checkbox", { name: "全选" }));
    await user.click(
      within(screen.getByRole("toolbar", { name: "所选项目的操作" })).getByRole("button", { name: "恢复" }),
    );
    const summary = await screen.findByText(/已恢复 1 项/);
    expect(summary).toHaveTextContent("1 项失败");
    expect(summary).not.toHaveTextContent("恢复结果未确认");
    expect(requests).toEqual(items.map((item) => item.id));
    expect(events).toEqual([sharedSpace.id]);
  } finally {
    stop();
  }
});
