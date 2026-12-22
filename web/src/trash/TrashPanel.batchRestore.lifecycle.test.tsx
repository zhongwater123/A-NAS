import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { expect, it, vi } from "vitest";

import type { TrashItem } from "../api.generated";
import { announceTrashed, onRestored } from "../files/changes";
import { deferred } from "../test/deferred";
import { filesHandlers, ownSpace, sharedSpace } from "../test/handlers/files";
import { restoredAs, trashHandlers, trashItem } from "../test/handlers/trash";
import { http, server } from "../test/server";
import { TrashPanel } from "./TrashPanel";

const bin = () => (
  <TrashPanel workspace={false} userId="user:owner" onShowInFiles={vi.fn()} onOpenWorkspace={vi.fn()} />
);
const fixture = (id: string, name: string, offset: number, kind: TrashItem["kind"] = "file") =>
  trashItem(name, {
    id: `trash:${id}`,
    entryId: `entry:${id}`,
    spaceId: sharedSpace.id,
    kind,
    originalPath: "",
    deletedAt: new Date(Date.now() - offset).toISOString(),
    purgeAt: new Date(Date.now() + 10 * 86400000).toISOString(),
  });
it("after explicit Replace, an uncertain applied second replacement stops the later folder rename", async () => {
  const items = [
    fixture("replace-one", "替换第一项.txt", 10000),
    fixture("replace-two", "替换第二项.txt", 20000),
    fixture("replace-three", "最后保留目录", 30000, "directory"),
  ];
  const displaced = fixture("displaced", "被移回回收站的当前文件.txt", 5000);
  let listed = items.slice(),
    reads = 0;
  const posts: Array<[string, string | undefined]> = [];
  const announcements: string[] = [];
  const stop = onRestored((id) => announcements.push(id));
  server.use(...filesHandlers({ spaces: [sharedSpace, ownSpace] }), ...trashHandlers(() => listed).handlers);
  server.use(
    http.get("/api/v1/trash", ({ response }) => {
      reads++;
      return response(200).json({ items: listed });
    }),
    http.post("/api/v1/trash/{trashId}/restore", async ({ params, request, response }) => {
      const body = await request.json();
      const id = params.trashId;
      posts.push([id, body.conflict]);
      if (body.conflict === "ask")
        return response(409).json({ error: { code: "name_conflict", message: "name conflict" } });
      const selected = items.find((row) => row.id === id)!;
      listed = listed.filter((row) => row.id !== id);
      if (id === items[1].id) {
        listed.push(displaced);
        // A failed replacement response can follow a real displacement.
        return response(409).json({
          error: { code: "name_conflict", message: "replacement changed the target before failure" },
        });
      }
      return response(200).json(restoredAs(selected, selected.name, { replaced: body.conflict === "replace" }));
    }),
  );
  const user = userEvent.setup();
  try {
    render(bin());
    await user.click(await screen.findByRole("checkbox", { name: "全选" }));
    await user.click(
      within(screen.getByRole("toolbar", { name: "所选项目的操作" })).getByRole("button", { name: "恢复" }),
    );
    const dialog = await screen.findByRole("dialog", { name: "同名项目" });
    expect(posts).toEqual(items.map((row) => [row.id, "ask"]));
    await user.click(within(dialog).getByRole("button", { name: "替换" }));
    const summary = await screen.findByText(/已恢复 \d+ 项/);
    expect(summary).toHaveTextContent(/已恢复 1 项/);
    expect(summary).toHaveTextContent(/未确认/);
    expect(summary).toHaveTextContent("另有 1 项未尝试");
    expect(summary).not.toHaveTextContent(/\d+ 项失败/);
    await waitFor(() => expect(reads).toBe(2));
    expect(posts).toEqual([...items.map((row) => [row.id, "ask"]), [items[0].id, "replace"], [items[1].id, "replace"]]);
    expect(announcements).toEqual([sharedSpace.id]);
    expect(await screen.findByTitle(displaced.name)).toBeVisible();
    expect(screen.getByTitle(items[2].name)).toBeVisible();
    expect(screen.queryByRole("dialog", { name: "同名项目" })).toBeNull();
  } finally {
    stop();
  }
});

it("a closed bin still announces a confirmed admitted restore but stops on later unknown, with no hidden GET", async () => {
  const items = [
    fixture("close-one", "关闭前已恢复.txt", 10000),
    fixture("close-two", "关闭后不确认.txt", 20000),
    fixture("close-three", "关闭后未提交.txt", 30000),
  ];
  let reads = 0;
  const posts: string[] = [];
  const announced: string[] = [];
  const stop = onRestored((id) => announced.push(id));
  const sent = deferred();
  const reply = deferred();
  const returned = deferred();
  server.use(...filesHandlers({ spaces: [sharedSpace] }), ...trashHandlers(() => items).handlers);
  server.use(
    http.get("/api/v1/trash", ({ response }) => {
      reads++;
      return response(200).json({ items });
    }),
    http.post("/api/v1/trash/{trashId}/restore", async ({ params, response }) => {
      posts.push(params.trashId);
      const selected = items.find((row) => row.id === params.trashId)!;
      if (selected === items[1]) {
        sent.resolve();
        await reply.promise;
        returned.resolve();
        return response.untyped(HttpResponse.error());
      }
      return response(200).json(restoredAs(selected, selected.name));
    }),
  );
  const user = userEvent.setup();
  const panel = render(bin());
  try {
    await user.click(await screen.findByRole("checkbox", { name: "全选" }));
    await user.click(
      within(screen.getByRole("toolbar", { name: "所选项目的操作" })).getByRole("button", { name: "恢复" }),
    );
    await sent.promise;
    expect(announced).toEqual([sharedSpace.id]);
    panel.unmount();
    await act(async () => {
      reply.resolve();
      await returned.promise;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(posts).toEqual(items.slice(0, 2).map((row) => row.id));
    expect(announced).toEqual([sharedSpace.id]);
    expect(reads).toBe(1);
  } finally {
    reply.resolve();
    panel.unmount();
    stop();
  }
});

it("failed automatic bin reconciliation leaves only the unsent selection and requires explicit GET retry and restore gesture", async () => {
  const items = [
    fixture("retry-one", "已恢复.txt", 10000),
    fixture("retry-two", "未确认.txt", 20000),
    fixture("retry-three", "仍未尝试.txt", 30000),
  ];
  let listed = items.slice(),
    reads = 0;
  const posts: string[] = [];
  const announcements: string[] = [];
  const stop = onRestored((id) => announcements.push(id));
  server.use(...filesHandlers({ spaces: [sharedSpace] }), ...trashHandlers(() => listed).handlers);
  server.use(
    http.get("/api/v1/trash", ({ response }) => {
      if (++reads === 2)
        return response.untyped(
          HttpResponse.json({ error: { code: "unavailable", message: "temporary read failed" } }, { status: 503 }),
        );
      return response(200).json({ items: listed });
    }),
    http.post("/api/v1/trash/{trashId}/restore", ({ params, response }) => {
      posts.push(params.trashId);
      const selected = items.find((row) => row.id === params.trashId)!;
      if (selected === items[1]) return response.untyped(HttpResponse.error());
      listed = listed.filter((row) => row.id !== params.trashId);
      return response(200).json(restoredAs(selected, selected.name));
    }),
  );
  const user = userEvent.setup();
  try {
    render(bin());
    await user.click(await screen.findByRole("checkbox", { name: "全选" }));
    await user.click(
      within(screen.getByRole("toolbar", { name: "所选项目的操作" })).getByRole("button", { name: "恢复" }),
    );
    expect(await screen.findByText(/恢复结果未确认/)).toBeVisible();
    const retry = await screen.findByRole("button", { name: "重试文件" });
    const toolbar = within(screen.getByRole("toolbar", { name: "所选项目的操作" }));
    expect(toolbar.getByRole("button", { name: "恢复" })).toBeDisabled();
    expect(screen.getByRole("checkbox", { name: "选择 " + items[1].name })).not.toBeChecked();
    expect(screen.getByRole("checkbox", { name: "选择 " + items[2].name })).toBeChecked();
    expect(posts).toEqual([items[0].id, items[1].id]);
    expect(reads).toBe(2);
    await user.click(retry);
    await waitFor(() => expect(toolbar.getByRole("button", { name: "恢复" })).toBeEnabled());
    expect(reads).toBe(3);
    expect(posts).toHaveLength(2);
    await user.click(toolbar.getByRole("button", { name: "恢复" }));
    await waitFor(() => expect(posts).toEqual(items.map((row) => row.id)));
    await waitFor(() => expect(announcements).toEqual([sharedSpace.id, sharedSpace.id]));
    expect(screen.getByRole("checkbox", { name: "选择 " + items[1].name })).not.toBeChecked();
  } finally {
    stop();
  }
});

it("external reread replaces an unsent same-ID deletion while middle awaits; do not select its newer version", async () => {
  const items = [
    fixture("newer-one", "前一项.txt", 10000),
    fixture("newer-two", "待回执.txt", 20000),
    fixture("newer-three", "原末尾.txt", 30000),
  ];
  const newer = { ...items[2], name: "同ID的新删除.txt", deletedAt: new Date().toISOString() };
  let listed = items.slice(),
    reads = 0;
  const posts: string[] = [];
  const sent = deferred(),
    reply = deferred();
  server.use(...filesHandlers({ spaces: [sharedSpace] }), ...trashHandlers(() => listed).handlers);
  server.use(
    http.get("/api/v1/trash", ({ response }) => {
      reads++;
      return response(200).json({ items: listed });
    }),
    http.post("/api/v1/trash/{trashId}/restore", async ({ params, response }) => {
      posts.push(params.trashId);
      const selected = items.find((row) => row.id === params.trashId)!;
      if (selected === items[1]) {
        sent.resolve();
        await reply.promise;
        return response.untyped(HttpResponse.error());
      }
      listed = listed.filter((row) => row.id !== params.trashId);
      return response(200).json(restoredAs(selected, selected.name));
    }),
  );
  const user = userEvent.setup();
  render(bin());
  try {
    await user.click(await screen.findByRole("checkbox", { name: "全选" }));
    await user.click(
      within(screen.getByRole("toolbar", { name: "所选项目的操作" })).getByRole("button", { name: "恢复" }),
    );
    await sent.promise;
    listed = [items[1], newer];
    act(() => announceTrashed());
    await screen.findByRole("checkbox", { name: "选择 " + newer.name });
    expect(screen.getByRole("checkbox", { name: "选择 " + newer.name })).not.toBeChecked();
    reply.resolve();
    expect(await screen.findByText(/恢复结果未确认/)).toBeVisible();
    await waitFor(() => expect(reads).toBe(3));
    expect(posts).toEqual([items[0].id, items[1].id]);
    expect(screen.getByRole("checkbox", { name: "选择 " + newer.name })).not.toBeChecked();
  } finally {
    reply.resolve();
  }
});
