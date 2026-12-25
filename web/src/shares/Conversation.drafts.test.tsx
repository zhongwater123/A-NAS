import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { expect, it } from "vitest";

import type { MemberShareMessage, operations } from "../api.generated";
import { deferred } from "../test/deferred";
import { memberShare, message, readCursors, recipient, sharesHandlers } from "../test/handlers/shares";
import { apiError, http, server } from "../test/server";
import { SharesPanel } from "./SharesPanel";
import { SharesProvider } from "./SharesProvider";

const members = [recipient("bob", { lastMessage: 0 }), recipient("carol", { lastMessage: 0 })];
const firstShare = memberShare({ recipients: members });
const secondShare = memberShare({
  id: "s2",
  recipients: members,
  entries: [{ ...firstShare.entries[0], path: "另一个分享.txt" }],
});
type Reply = operations["sendShareMessage"]["requestBody"]["content"]["application/json"];
type Delivery = "lost" | "refused" | "wrong" | "empty" | "invalid" | { wait: Promise<void>; lost: boolean };

function delayedReply(lost = false) {
  const { promise, resolve } = deferred();
  return { wait: promise, lost, release: resolve };
}

function serve(...plans: Delivery[]) {
  const posts: (Reply & { shareId: string })[] = [];
  const messages = new Map<string, MemberShareMessage[]>();
  const accepted = new Map<string, { post: (typeof posts)[number]; reply: MemberShareMessage }>();
  const thread = (shareId: string, recipientId: string) => `${shareId}:${recipientId}`;
  const reads = readCursors();
  server.use(
    ...sharesHandlers({
      sent: [firstShare, secondShare],
      messages: (recipientId, shareId) => messages.get(thread(shareId, recipientId)) ?? [],
    }),
    reads.handler,
    http.post("/api/v1/shares/{shareId}/messages", async ({ params, request, response }) => {
      const post = { ...(await request.json()), shareId: params.shareId };
      const plan = plans[posts.push(post) - 1];
      if (plan === "refused") {
        return response("default").json(apiError("share_recipient_unavailable"), { status: 409 });
      }
      const prior = accepted.get(post.requestId);
      if (
        prior &&
        (prior.post.shareId !== post.shareId ||
          prior.post.recipientId !== post.recipientId ||
          prior.post.text !== post.text)
      ) {
        return response("default").json(apiError("share_request_conflict"), { status: 409 });
      }
      const slot = thread(post.shareId, post.recipientId);
      const existing = messages.get(slot) ?? [];
      const reply = prior?.reply ?? message(existing.length + 1, post.text);
      if (!prior) {
        messages.set(slot, [...existing, reply]);
        accepted.set(post.requestId, { post, reply });
      }
      // The member's message exists before a successful response can reach the client.
      if (typeof plan === "object") await plan.wait;
      if (plan === "lost" || (typeof plan === "object" && plan.lost)) return HttpResponse.error();
      if (plan === "empty") return response.untyped(new HttpResponse(null, { status: 204 }));
      if (plan === "wrong") return response(201).json({ ...reply, text: "另一条" });
      if (plan === "invalid") return response(201).json({ ...reply, createdAt: "2026-02-30T11:22:33Z" });
      return response(201).json(reply);
    }),
  );
  return { posts, records: (shareId: string, recipientId: string) => messages.get(thread(shareId, recipientId)) ?? [] };
}

const chat = () => within(screen.getByRole("complementary", { name: "私聊" }));
const editor = () => chat().getByRole("textbox", { name: "回复" });
const change = (value: string) => fireEvent.change(editor(), { target: { value } });
const sendError = () => chat().queryByRole("alert");

async function openSent() {
  const user = userEvent.setup();
  render(
    <SharesProvider userId="alice" active onOpen={() => undefined}>
      <SharesPanel />
    </SharesProvider>,
  );
  const open = async (name: RegExp) => {
    await user.click(await screen.findByRole("button", { name }));
    await screen.findByRole("textbox", { name: "回复" });
  };
  await user.click(screen.getByRole("button", { name: "我发出的分享" }));
  await open(/计划.txt/);
  return {
    user,
    open,
    choose: (name: string) => user.click(chat().getByRole("button", { name })),
    send: () => user.click(chat().getByRole("button", { name: "发送回复" })),
  };
}

it("keeps unsent Bob and Carol drafts separately without sending on switch", async () => {
  const { posts } = serve();
  const { choose } = await openSent();
  change("只给 Bob 的草稿");
  await choose("carol");
  expect(editor()).toHaveValue("");
  change("只给 Carol 的草稿");
  await choose("bob");
  expect(editor()).toHaveValue("只给 Bob 的草稿");
  await choose("carol");
  expect(editor()).toHaveValue("只给 Carol 的草稿");
  expect(posts).toEqual([]);
});

it("only an explicit unchanged retry in the same discussion uses a lost receipt's key", async () => {
  const { posts, records } = serve("lost", "refused");
  const { choose, send } = await openSent();
  const sameText = "请核对这份合成清单";
  change(sameText);
  await send();
  await chat().findByText(/连接中断/);
  expect(posts).toHaveLength(1);
  await choose("carol");
  expect(editor()).toHaveValue("");
  expect(sendError()).toBeNull();
  await choose("bob");
  expect(editor()).toHaveValue(sameText);
  expect(sendError()).toHaveTextContent("网络连接中断");
  expect(posts).toHaveLength(1);

  // A refusal of the new retry does not settle the old unanswered request.
  await send();
  await chat().findByText(/所选成员的账号当前不可用/);
  expect(posts[1]?.requestId).toBe(posts[0].requestId);
  await choose("carol");
  change(sameText);
  await send();
  await waitFor(() => expect(editor()).toHaveValue(""));
  expect(posts[2].requestId).not.toBe(posts[0].requestId);
  expect(records("s1", "carol")).toHaveLength(1);
  await choose("bob");
  expect(editor()).toHaveValue(sameText);
  expect(sendError()).toHaveTextContent("不可用");
  await send();
  await waitFor(() => expect(editor()).toHaveValue(""));
  expect(posts.map(({ recipientId, requestId }) => [recipientId, requestId])).toEqual([
    ["bob", posts[0].requestId],
    ["bob", posts[0].requestId],
    ["carol", posts[2].requestId],
    ["bob", posts[0].requestId],
  ]);
  expect(records("s1", "bob")).toHaveLength(1);
});

it("reuses a lost receipt's exact key when a temporary edit is reverted before the retry", async () => {
  const { posts, records } = serve("lost");
  const { user, send } = await openSent();
  const intent = "review packet";
  await user.type(editor(), intent);
  await send();
  expect(await chat().findByRole("alert")).toHaveTextContent("网络连接中断");
  expect(records("s1", "bob")).toHaveLength(1);
  await user.type(editor(), "x");
  expect(editor()).toHaveValue(intent + "x");
  await user.keyboard("{Backspace}");
  expect(editor()).toHaveValue(intent);
  expect(posts).toHaveLength(1);

  await send();
  await waitFor(() => expect(editor()).toHaveValue(""));
  expect(posts.map(({ recipientId, text }) => [recipientId, text])).toEqual([
    ["bob", intent],
    ["bob", intent],
  ]);
  expect.soft(records("s1", "bob"), "the fake server recorded exactly one reply").toHaveLength(1);
  expect.soft(posts[1].requestId).toBe(posts[0].requestId);
});

it("reuses each lost text's own key after another text was lost too", async () => {
  const { posts, records } = serve("lost", "lost");
  const { send } = await openSent();
  for (const text of ["第一句", "第二句"]) {
    change(text);
    await send();
    await waitFor(() => expect(sendError()).toHaveTextContent("网络连接中断"));
  }
  change("第一句");
  await send();
  await waitFor(() => expect(editor()).toHaveValue(""));
  expect(posts.map(({ text }) => text)).toEqual(["第一句", "第二句", "第一句"]);
  expect(posts[1].requestId).not.toBe(posts[0].requestId);
  expect(posts[2].requestId).toBe(posts[0].requestId);
  expect(records("s1", "bob").map(({ text }) => text)).toEqual(["第一句", "第二句"]);
});

it("keeps the other lost receipt through a successful retry if rereading the discussion fails", async () => {
  const { posts, records } = serve("lost", "lost");
  const { choose, send } = await openSent();
  server.use(http.get("/api/v1/shares/{shareId}/messages", () => HttpResponse.error()));
  for (const text of ["第一句", "第二句", "第一句"]) {
    change(text);
    await send();
    await waitFor(() => expect(editor()).toBeEnabled());
  }
  expect(editor()).toHaveValue("");
  await choose("carol");
  await choose("bob");
  change("第二句");
  await send();
  await waitFor(() => expect(editor()).toHaveValue(""));
  expect(posts[3].requestId).toBe(posts[1].requestId);
  expect(records("s1", "bob")).toHaveLength(2);
});

it.each(["wrong", "empty", "invalid"] as const)(
  "preserves the draft and key after a %s success receipt",
  async (plan) => {
    const { posts, records } = serve(plan);
    const { send } = await openSent();
    change("请查收");
    await send();
    await waitFor(() => expect(editor()).toBeEnabled());
    expect(editor()).toHaveValue("请查收");
    expect(sendError()).toBeInTheDocument();
    await send();
    await waitFor(() => expect(editor()).toHaveValue(""));
    expect(posts[1].requestId).toBe(posts[0].requestId);
    expect(records("s1", "bob")).toHaveLength(1);
  },
);

it("sends the words of a lost reply anew once a later reply shows that it arrived", async () => {
  const { posts, records } = serve("lost", "lost");
  const { send } = await openSent();
  for (const text of ["出发了吗", "好的"]) {
    change(text);
    await send();
    await waitFor(() => expect(sendError()).toHaveTextContent("网络连接中断"));
  }
  change("出发了吗");
  await send();
  await waitFor(() => expect(editor()).toHaveValue(""));
  // The confirmed reply read the conversation again: the lost one is there.
  expect(await chat().findByText("好的")).toBeInTheDocument();

  change("好的");
  await send();
  await waitFor(() => expect(editor()).toHaveValue(""));
  expect(posts[3].requestId).not.toBe(posts[1].requestId);
  expect(records("s1", "bob").map(({ text }) => text)).toEqual(["出发了吗", "好的", "好的"]);
});

it.each(["edit", "first refusal"] as const)("gets a new key after %s", async (kind) => {
  const { posts, records } = serve(kind === "edit" ? "lost" : "refused");
  const { send } = await openSent();
  change("首次发送的内容");
  await send();
  await waitFor(() => expect(sendError()).toBeInTheDocument());
  if (kind === "edit") change("修改后的新内容");
  await send();
  await waitFor(() => expect(editor()).toHaveValue(""));
  expect(posts).toHaveLength(2);
  expect(posts[1].requestId).not.toBe(posts[0].requestId);
  expect(records("s1", "bob").map(({ text }) => text)).toEqual(
    kind === "edit" ? ["首次发送的内容", "修改后的新内容"] : ["首次发送的内容"],
  );
});

it.each([false, true])("routes a late receipt back only to its originating recipient (lost: %s)", async (lost) => {
  const bob = delayedReply(lost);
  const { posts } = serve(bob);
  const { choose, send } = await openSent();
  try {
    change("Bob 在途的回复");
    await send();
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(editor()).toBeDisabled();
    await choose("carol");
    expect(editor()).toBeEnabled();
    change("Carol 尚未发送的文字");
    await act(async () => bob.release());

    await choose("bob");
    if (lost) {
      await chat().findByText(/连接中断/);
      expect(editor()).toHaveValue("Bob 在途的回复");
    } else {
      await waitFor(() => expect(editor()).toHaveValue(""));
      expect(await chat().findByText("Bob 在途的回复")).toBeInTheDocument();
    }
    await choose("carol");
    expect(editor()).toHaveValue("Carol 尚未发送的文字");
    expect(sendError()).toBeNull();
    expect(chat().queryByText("Bob 在途的回复")).toBeNull();
    expect(posts).toHaveLength(1);
  } finally {
    bob.release();
  }
});

it("does not carry drafts or late receipts across a different open share", async () => {
  const late = delayedReply();
  const { posts } = serve(late);
  // Explicitly observe the re-read caused by settling the old successful send.
  const secondShareReads: string[] = [];
  server.use(
    http.get("/api/v1/shares/{shareId}", ({ params }) => {
      if (params.shareId === "s2") secondShareReads.push(params.shareId);
    }),
  );
  const { choose, open, send } = await openSent();
  try {
    await choose("carol");
    change("第一份分享的未发送 Carol 草稿");
    await choose("bob");
    change("第一份分享的 Bob 回复");
    await send();
    await waitFor(() => expect(posts).toHaveLength(1));
    await open(/另一个分享.txt/);
    expect(editor()).toHaveValue("");
    change("第二份分享的 Bob 草稿");
    const before = secondShareReads.length;
    await act(async () => late.release());
    await waitFor(() => expect(secondShareReads.length).toBeGreaterThan(before));
    expect(editor()).toHaveValue("第二份分享的 Bob 草稿");
    expect(sendError()).toBeNull();
    expect(chat().queryByText("第一份分享的 Bob 回复")).toBeNull();
    expect(posts).toHaveLength(1);

    await open(/计划.txt/);
    expect(await chat().findByText("第一份分享的 Bob 回复")).toBeInTheDocument();
    await choose("carol");
    expect(editor()).toHaveValue("");
  } finally {
    late.release();
  }
});
