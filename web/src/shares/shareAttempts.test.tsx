import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { expect, it, vi } from "vitest";

import { setSession, setWriteGate } from "../api/client";
import type { CreateMemberShare, FileEntry, SaveMemberShare } from "../api.generated";
import { deferred } from "../test/deferred";
import { session } from "../test/fixtures";
import { entry, filesHandlers, folder, ownSpace, sharedSpace } from "../test/handlers/files";
import { memberShare, saveJob, sharesHandlers } from "../test/handlers/shares";
import { apiError, http, server } from "../test/server";
import { SaveDialog } from "./SaveDialog";
import { ShareComposer } from "./ShareComposer";
import { SharesProvider, useShares } from "./SharesProvider";

const sources = [entry("草稿.txt"), entry("计划.txt")];
const bob = { id: "bob", username: "Bob" };
const carol = { id: "carol", username: "Carol" };
const sentButton = () => screen.getByRole("button", { name: "发送分享" });
const message = () => screen.getByRole("textbox", { name: "留言" });
const saveButton = () => screen.getByRole("button", { name: "保存到此文件夹" });
const selectFolder = (name: string) => screen.findByRole("button", { name });

function Launcher() {
  const { compose } = useShares();
  return <button onClick={() => compose(sources)}>新分享</button>;
}

async function choosePeople() {
  fireEvent.click(await screen.findByRole("checkbox", { name: bob.username }));
  fireEvent.click(screen.getByRole("checkbox", { name: carol.username }));
}

it("reuses the original share key after a revised message is refused", async () => {
  const sent: CreateMemberShare[] = [];
  const accepted = new Map<string, ReturnType<typeof memberShare>>();
  const open = vi.fn();
  const original = "整理计划🙂";
  server.use(
    ...sharesHandlers({ members: [bob, carol] }),
    http.post("/api/v1/shares", async ({ request, response }) => {
      const body = await request.json();
      sent.push(body);
      if (body.message !== original)
        return response("default").json(apiError("invalid_share_request"), { status: 400 });
      const existing = accepted.get(body.requestId);
      const share = existing ?? memberShare({ id: `sent:${accepted.size + 1}`, status: "preparing" });
      accepted.set(body.requestId, share);
      return sent.length === 1 ? HttpResponse.error() : response(202).json(share);
    }),
  );

  const user = userEvent.setup();
  render(
    <SharesProvider userId="alice" active={false} windowVisible={false} onOpen={open}>
      <Launcher />
    </SharesProvider>,
  );
  await user.click(screen.getByRole("button", { name: "新分享" }));
  await choosePeople();

  fireEvent.change(message(), { target: { value: original } });
  await user.click(sentButton());
  expect(await screen.findByRole("alert")).toHaveTextContent("连接中断");
  expect(open).not.toHaveBeenCalled();

  // This space is part of the actual request body, not a canonicalized key.
  fireEvent.change(message(), { target: { value: original + " " } });
  expect(sent).toHaveLength(1);
  await user.click(sentButton());
  expect(await screen.findByRole("alert")).toHaveTextContent("请求无效");
  fireEvent.change(message(), { target: { value: original } });
  expect(sent).toHaveLength(2);
  await user.click(sentButton());

  await waitFor(() => expect(screen.queryByRole("dialog", { name: "分享给成员" })).toBeNull());
  expect(open).toHaveBeenCalledTimes(1);
  expect(sent).toHaveLength(3);
  expect(sent[0]).toMatchObject({
    message: original,
    recipientIds: [bob.id, carol.id],
    sourceIds: sources.map(({ id }) => id),
  });
  expect(sent[1]).toMatchObject({ ...sent[0], message: original + " ", requestId: expect.any(String) });
  expect(sent[1].requestId).not.toBe(sent[0].requestId);
  expect(sent[2]).toEqual(sent[0]);
  expect(accepted.size).toBe(1);

  // A new, deliberately opened operation is not a retry of the old window.
  await user.click(screen.getByRole("button", { name: "新分享" }));
  await choosePeople();
  fireEvent.change(message(), { target: { value: original } });
  await user.click(sentButton());
  await waitFor(() => expect(open).toHaveBeenCalledTimes(2));
  expect(sent[3]).toEqual({ ...sent[0], requestId: expect.any(String) });
  expect(sent[3].requestId).not.toBe(sent[0].requestId);
  expect(accepted.size).toBe(2);
});

it("uses different keys when recipient or source order actually changes", async () => {
  const sent: CreateMemberShare[] = [];
  server.use(
    ...sharesHandlers({ members: [bob, carol] }),
    http.post("/api/v1/shares", async ({ request }) => {
      sent.push(await request.json());
      return HttpResponse.error();
    }),
  );

  const onCreated = vi.fn();
  const tree = (entries: FileEntry[]) => <ShareComposer entries={entries} onClose={() => {}} onCreated={onCreated} />;
  const view = render(tree(sources));
  await choosePeople();
  const send = async (count: number) => {
    fireEvent.click(sentButton());
    expect(await screen.findByRole("alert")).toHaveTextContent("连接中断");
    expect(sent).toHaveLength(count);
  };
  await send(1);
  fireEvent.click(screen.getByRole("checkbox", { name: bob.username }));
  fireEvent.click(screen.getByRole("checkbox", { name: bob.username }));
  await send(2);
  view.rerender(tree(sources.toReversed()));
  await send(3);
  view.rerender(tree(sources));
  fireEvent.click(screen.getByRole("checkbox", { name: carol.username }));
  fireEvent.click(screen.getByRole("checkbox", { name: carol.username }));
  await send(4);

  expect(sent.map(({ recipientIds }) => recipientIds)).toEqual([
    [bob.id, carol.id],
    [carol.id, bob.id],
    [carol.id, bob.id],
    [bob.id, carol.id],
  ]);
  expect(sent[2].sourceIds).toEqual(sources.map(({ id }) => id).toReversed());
  expect(new Set(sent.slice(0, 3).map(({ requestId }) => requestId)).size).toBe(3);
  expect(sent[3]).toEqual(sent[0]);
  expect(onCreated).not.toHaveBeenCalled();
});

it("reuses the original save request after trying another target whose result is also unknown", async () => {
  const shared = memberShare();
  const destination = folder("收件箱", { id: "inbox", spaceId: ownSpace.id });
  const sent: SaveMemberShare[] = [];
  const accepted = new Map<string, ReturnType<typeof saveJob>>();
  const onSaved = vi.fn();
  server.use(
    ...filesHandlers({ spaces: [ownSpace, sharedSpace], entries: [destination] }),
    http.post("/api/v1/shares/{shareId}/save", async ({ params, request, response }) => {
      const body = await request.json();
      sent.push(body);
      const old = accepted.get(body.requestId);
      const job = old ?? saveJob({ id: `job:${accepted.size + 1}`, shareId: params.shareId, entryIds: body.entryIds });
      accepted.set(body.requestId, job);
      return sent.length <= 2 ? HttpResponse.error() : response(202).json(job);
    }),
  );
  const user = userEvent.setup();
  render(<SaveDialog share={shared} entryIds={["e1"]} onClose={() => {}} onSaved={onSaved} />);
  const picker = within(screen.getByRole("dialog", { name: "保存到我的空间" }));
  const spaces = within(picker.getByRole("navigation", { name: "目标空间" }));

  await user.click(await selectFolder(destination.name));
  await waitFor(() => expect(saveButton()).toBeEnabled());
  await user.click(saveButton());
  expect(await picker.findByRole("alert")).toHaveTextContent("连接中断");
  await user.click(spaces.getByRole("button", { name: "共享空间" }));
  await waitFor(() => expect(saveButton()).toBeEnabled());
  expect(sent).toHaveLength(1);
  await user.click(saveButton());
  expect(await picker.findByRole("alert")).toHaveTextContent("连接中断");

  await user.click(spaces.getByRole("button", { name: "个人空间" }));
  await user.click(await selectFolder(destination.name));
  await waitFor(() => expect(saveButton()).toBeEnabled());
  expect(sent).toHaveLength(2);
  await user.click(saveButton());
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  expect(sent).toHaveLength(3);
  expect(sent[0].target).toEqual({ rootId: ownSpace.id, parentId: destination.id });
  expect(sent[1].target).toEqual({ rootId: sharedSpace.id, parentId: "" });
  expect(sent[1].requestId).not.toBe(sent[0].requestId);
  expect(sent[2]).toEqual(sent[0]);
  expect(accepted.size).toBe(2);
  expect(onSaved).toHaveBeenCalledWith(accepted.get(sent[0].requestId), {
    spaceId: ownSpace.id,
    spaceKind: "private",
    folders: [{ id: destination.id, name: destination.name }],
  });
});

it.each([
  { status: 400, code: "invalid_share_request", notice: "请求无效" },
  { status: 429, code: "share_busy", notice: "正在处理的分享任务较多" },
] as const)(
  "bounds uncertain intents without using capacity for a fresh $code refusal",
  async ({ status, code, notice }) => {
    const sent: CreateMemberShare[] = [];
    server.use(
      ...sharesHandlers({ members: [bob, carol] }),
      http.post("/api/v1/shares", async ({ request, response }) => {
        const body = await request.json();
        sent.push(body);
        if (
          body.message?.startsWith("拒绝示例") ||
          (body.message === "第 0 版" && sent.filter(({ message }) => message === "第 0 版").length === 2)
        ) {
          return response("default").json(apiError(code), { status });
        }
        if (body.message === "第 15 版" && code === "share_busy")
          return response("default").json(apiError("request_failed"), { status: 429 });
        return HttpResponse.error();
      }),
    );
    const onCreated = vi.fn();
    render(<ShareComposer entries={sources} onClose={() => {}} onCreated={onCreated} />);
    await choosePeople();
    const send = async (words: string, notice: string) => {
      fireEvent.change(message(), { target: { value: words } });
      fireEvent.click(sentButton());
      expect(await screen.findByRole("alert")).toHaveTextContent(notice);
    };
    const release = setWriteGate(async () => false);
    try {
      for (let i = 0; i < 17; i++) await send(`未授权示例 ${i}`, "没有允许 VNAS 这一步");
      expect(sent).toHaveLength(0);
    } finally {
      release();
    }
    for (let i = 0; i < 17; i++) await send(`拒绝示例 ${i}`, notice);
    expect(new Set(sent.map(({ requestId }) => requestId)).size).toBe(17);
    await send("拒绝示例 16", notice);
    expect(sent[17]).toEqual(sent[16]);

    const start = sent.length;
    for (let i = 0; i < 16; i++) {
      await send(`第 ${i} 版`, i === 15 && code === "share_busy" ? "请求失败" : "连接中断");
    }
    expect(new Set(sent.slice(start).map(({ requestId }) => requestId)).size).toBe(16);
    await send("第 16 版", "本次分享内容未发送");
    expect(sent).toHaveLength(start + 16);
    expect(message()).toHaveValue("第 16 版");

    // A fresh refusal of an existing uncertain key does not create space.
    await send("第 0 版", notice);
    expect(sent.at(-1)).toEqual(sent[start]);
    await send("第 16 版", "本次分享内容未发送");
    expect(sent).toHaveLength(start + 17);
    await send("第 0 版", "连接中断");
    expect(sent).toHaveLength(start + 18);
    expect(sent.at(-1)).toEqual(sent[start]);
    expect(onCreated).not.toHaveBeenCalled();
  },
);

it.each(["share", "save"] as const)(
  "does not settle an old %s reply after session renewal, but can explicitly retry under the same member",
  async (kind) => {
    const oldResponse = deferred();
    const sent: Array<{ key: string; token: string | null }> = [];
    const completed = vi.fn();
    const actor = { id: kind === "share" ? "alice" : "bob" };
    const firstToken = "old-fixture-token";
    const nextToken = "next-fixture-token";
    const shared = memberShare();
    const record = async (request: Request) => {
      const { requestId } = (await request.json()) as CreateMemberShare | SaveMemberShare;
      sent.push({ key: requestId, token: request.headers.get("X-CSRF-Token") });
      if (sent.length === 1) await oldResponse.promise;
    };
    server.use(
      ...sharesHandlers({ members: [bob, carol] }),
      ...filesHandlers({ spaces: [ownSpace] }),
      http.post("/api/v1/shares", async ({ request, response }) => {
        await record(request);
        return response(202).json(shared);
      }),
      http.post("/api/v1/shares/{shareId}/save", async ({ request, response }) => {
        await record(request);
        return response(202).json(saveJob());
      }),
    );
    setSession(session(actor, { csrfToken: firstToken }));
    try {
      if (kind === "share") {
        render(<ShareComposer entries={sources} onClose={() => {}} onCreated={completed} />);
        await choosePeople();
      } else {
        render(<SaveDialog share={shared} entryIds={["e1"]} onClose={() => {}} onSaved={completed} />);
      }
      const button = (kind === "share" ? sentButton : saveButton)();
      await waitFor(() => expect(button).toBeEnabled());
      act(() => {
        // Two events can enter the handler before React applies disabled.
        button.click();
        button.click();
      });
      await waitFor(() => expect(sent.length).toBeGreaterThan(0));
      setSession(session(actor, { csrfToken: nextToken }));
      await act(async () => oldResponse.resolve());
      await waitFor(() => expect(button).toBeEnabled());
      expect(completed).not.toHaveBeenCalled();
      expect(sent).toEqual([{ key: expect.any(String), token: firstToken }]);

      fireEvent.click(button);
      await waitFor(() => expect(completed).toHaveBeenCalledTimes(1));
      expect(sent).toEqual([sent[0], { key: sent[0].key, token: nextToken }]);
    } finally {
      oldResponse.resolve();
      setSession();
    }
  },
);
