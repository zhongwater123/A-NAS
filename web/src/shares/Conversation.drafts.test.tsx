import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { expect, it } from "vitest";

import type { MemberShareMessage, operations } from "../api.generated";
import { deferred } from "../test/deferred";
import { memberShare, message, readCursors, recipient, sharesHandlers } from "../test/handlers/shares";
import { apiError, http, server } from "../test/server";
import { fixToday, TODAY } from "../test/today";
import { SharesPanel } from "./SharesPanel";
import { SharesProvider } from "./SharesProvider";

fixToday();

const at = (hours: number) => new Date(TODAY.getTime() + hours * 3_600_000).toISOString();
const recipients = [recipient("bob", { lastMessage: 0 }), recipient("carol", { lastMessage: 0 })];
const plan1 = memberShare({ recipients });
const plan2 = memberShare({ id: "s2", recipients, entries: [{ ...plan1.entries[0], path: "另一个分享.txt" }] });

type Reply = operations["sendShareMessage"]["requestBody"]["content"]["application/json"];
// What becomes of a reply, and what is then said of it: refused, stored with
// the answer lost, or stored and answered with no receipt of it.
const says = {
  refused: "所选成员的账号当前不可用",
  lost: "网络连接中断，请检查网络后重试",
  wrong: "服务返回的内容不完整，请稍后重试",
  empty: "服务返回的内容不完整，请稍后重试",
  invalid: "服务返回的内容不完整，请稍后重试",
};
type Outcome = keyof typeof says | "accepted";

// serve answers the shares alice sent. Like the NAS it stores one message for
// each request ID; outcomes say in turn what becomes of the replies. posts are
// the replies it got, and said what it stored.
function serve(...outcomes: Array<Outcome | Promise<Outcome>>) {
  const posts: Array<[shareId: string, reply: Reply]> = [];
  const threads: Record<string, MemberShareMessage[]> = {};
  const receipts = new Map<string, MemberShareMessage>();
  const thread = (recipientId: string, shareId = "s1") => (threads[`${shareId} ${recipientId}`] ??= []);
  server.use(
    ...sharesHandlers({ sent: [plan1, plan2], messages: thread }),
    readCursors().handler,
    http.post("/api/v1/shares/{shareId}/messages", async ({ params, request, response }) => {
      const reply = await request.json();
      const outcome = await outcomes[posts.push([params.shareId, reply]) - 1];
      if (outcome === "refused")
        return response("default").json(apiError("share_recipient_unavailable"), { status: 409 });
      const stored = thread(reply.recipientId, params.shareId);
      const receipt = receipts.get(reply.requestId) ?? message(stored.length + 1, reply.text);
      if (!receipts.has(reply.requestId)) stored.push(receipt);
      receipts.set(reply.requestId, receipt);
      if (outcome === "lost") return HttpResponse.error();
      if (outcome === "empty") return response.untyped(new HttpResponse(null, { status: 204 }));
      if (outcome === "wrong") return response(201).json({ ...receipt, text: "另一条" });
      if (outcome === "invalid") return response(201).json({ ...receipt, createdAt: "2026-02-30T11:22:33Z" });
      return response(201).json(receipt);
    }),
  );
  return { posts, said: (recipientId: string) => thread(recipientId).map(({ text }) => text) };
}

const chat = () => screen.getByRole("complementary", { name: "私聊" });
const editor = () => within(chat()).getByRole("textbox", { name: "回复" });
const log = () => within(chat()).getByRole("log", { name: "分享私聊" });
const write = (text: string) => fireEvent.change(editor(), { target: { value: text } });

// press clicks the button of that name.
async function press(name: string | RegExp, inside: HTMLElement = document.body) {
  await userEvent.click(await within(inside).findByRole("button", { name }));
}
const openShare = (name: RegExp) => press(name, screen.getByRole("navigation", { name: "分享列表" }));

// open shows userId the first of the shares: with alice, the talk with bob.
async function open(userId = "alice") {
  render(
    <SharesProvider userId={userId} active onOpen={() => undefined}>
      <SharesPanel />
    </SharesProvider>,
  );
  if (userId === "alice") await press("我发出的分享");
  await openShare(/计划.txt/);
  await screen.findByRole("textbox", { name: "回复" });
}

// send sends text, and waits for what is said of its outcome.
async function send(text: string, outcome: Outcome = "accepted") {
  write(text);
  await press("发送回复", chat());
  await waitFor(() => expect(editor()).toBeEnabled());
  expect(editor()).toHaveValue(outcome === "accepted" ? "" : text);
  if (outcome === "accepted") expect(within(chat()).queryByRole("alert")).toBeNull();
  else expect(within(chat()).getByRole("alert")).toHaveTextContent(says[outcome]);
}

it.each([
  {
    userId: "alice",
    read: { readThrough: 4 },
    shows: "昨天请看第二页10:00今天B<img src=x onerror=alert(1)>收到11:03谢谢11:30已读",
  },
  {
    userId: "bob",
    read: { readThrough: 3, senderReadThrough: 2 },
    shows: "昨天A请看第二页10:00今天<img src=x onerror=alert(1)>收到11:03未读A谢谢11:30",
  },
])("shows $userId the messages by day, as plain text, with whether the last of their own was read", async (reader) => {
  const bob = { id: "bob", username: "bob" };
  const messages = [
    { ...message(1, "请看第二页"), createdAt: at(-26) },
    { ...message(2, "<img src=x onerror=alert(1)>", bob), createdAt: at(-1) },
    { ...message(3, "收到", bob), createdAt: at(-0.95) },
    { ...message(4, "谢谢"), createdAt: at(-0.5) },
  ];
  const share = memberShare({ recipients: [recipient("bob", reader.read)] });
  server.use(...sharesHandlers({ sent: [share], received: [share], messages: () => messages }), readCursors().handler);
  await open(reader.userId);
  await within(log()).findByText("谢谢");
  expect(log()).toHaveTextContent(new RegExp(`^${reader.shows.replace(/[()]/g, "\\$&")}$`));
});

it("sends with Enter, and starts a line with Shift+Enter", async () => {
  const { posts } = serve();
  await open();
  expect(await within(chat()).findByText("还没有消息")).toBeVisible();
  await userEvent.type(editor(), "收到{Shift>}{Enter}{/Shift}谢谢");
  // This Enter only picks a word of the input method.
  fireEvent.keyDown(editor(), { key: "Enter", isComposing: true });
  expect(posts).toEqual([]);
  await userEvent.type(editor(), "{Enter}");
  await waitFor(() => expect(log()).toHaveTextContent("收到 谢谢"));
  expect(editor()).toHaveValue("");
  expect(posts).toEqual([["s1", { recipientId: "bob", requestId: expect.any(String), text: "收到\n谢谢" }]]);
  expect(within(chat()).getByRole("button", { name: "发送回复" })).toBeDisabled();
});

// keys gives for each reply the first one that had the same request ID.
const keys = (posts: Array<[string, Reply]>) =>
  posts.map(([, { requestId }]) => posts.findIndex(([, reply]) => reply.requestId === requestId));

it.each<{ rule: string; replies: Array<[text: string, outcome?: Outcome]>; sameAs: number[]; said: string[] }>([
  {
    rule: "under its key after a lost answer, whatever was refused since",
    replies: [["好", "lost"], ["好", "refused"], ["好"]],
    sameAs: [0, 0, 0],
    said: ["好"],
  },
  {
    rule: "each under its own key after two lost answers",
    replies: [["一", "lost"], ["二", "lost"], ["一"]],
    sameAs: [0, 1, 0],
    said: ["一", "二"],
  },
  { rule: "under its key after a wrong receipt", replies: [["好", "wrong"], ["好"]], sameAs: [0, 0], said: ["好"] },
  { rule: "under its key after an empty receipt", replies: [["好", "empty"], ["好"]], sameAs: [0, 0], said: ["好"] },
  { rule: "under its key after a broken receipt", replies: [["好", "invalid"], ["好"]], sameAs: [0, 0], said: ["好"] },
  { rule: "under a new key after a refusal", replies: [["好", "refused"], ["好"]], sameAs: [0, 1], said: ["好"] },
])("sends a reply again $rule", async ({ replies, sameAs, said }) => {
  const nas = serve(...replies.map(([, outcome = "accepted"]) => outcome));
  await open();
  for (const [text, outcome] of replies) await send(text, outcome);
  expect(keys(nas.posts)).toEqual(sameAs);
  expect(nas.said("bob")).toEqual(said);
});

it.each([
  { when: "is new once the first is seen to have arrived", unread: false, sameAs: [0, 1, 0, 3] },
  { when: "is the same while the messages cannot be read", unread: true, sameAs: [0, 1, 0, 1] },
])("a reply in the words of a lost one $when", async ({ unread, sameAs }) => {
  const { posts } = serve("lost", "lost");
  await open();
  await within(chat()).findByText("还没有消息");
  if (unread) server.use(http.get("/api/v1/shares/{shareId}/messages", () => HttpResponse.error()));
  await send("到了吗", "lost");
  await send("好的", "lost");
  write("到了吗");
  await press("发送回复", chat());
  await waitFor(() => expect(editor()).toHaveValue(""));
  // The accepted reply reads the messages again, the lost ones with it.
  if (unread) await within(chat()).findByRole("alert");
  else await within(log()).findByText("好的");
  write("好的");
  await press("发送回复", chat());
  await waitFor(() => expect(editor()).toHaveValue(""));
  expect(keys(posts)).toEqual(sameAs);
});

it.each([
  { outcome: "accepted" as const, left: "" },
  { outcome: "lost" as const, left: "收到" },
])("keeps each member's own draft while an answer is late, then $outcome", async ({ outcome, left }) => {
  const late = deferred<Outcome>();
  const { posts, said } = serve(late.promise);
  await open();
  write("收到");
  await press("发送回复", chat());
  expect(editor()).toBeDisabled();
  await press("carol", chat());
  expect(editor()).toHaveValue("");
  write("收到");
  await act(async () => late.resolve(outcome));
  await press("bob", chat());
  await waitFor(() => expect(editor()).toBeEnabled());
  expect(editor()).toHaveValue(left);
  await press("carol", chat());
  expect(editor()).toHaveValue("收到");
  expect(within(chat()).queryByRole("alert")).toBeNull();
  expect(log()).not.toHaveTextContent("收到");
  await press("发送回复", chat());
  await waitFor(() => expect(said("carol")).toEqual(["收到"]));
  expect(posts.map(([, reply]) => reply.recipientId)).toEqual(["bob", "carol"]);
  expect(keys(posts)).toEqual([0, 1]);
});

it("opens another share without this one's draft, and a late answer leaves the draft there", async () => {
  const late = deferred<Outcome>();
  const { said } = serve(late.promise);
  await open();
  write("第一份的回复");
  await press("发送回复", chat());
  await openShare(/另一个分享.txt/);
  await waitFor(() => expect(editor()).toHaveValue(""));
  write("第二份的草稿");
  await act(async () => late.resolve("accepted"));
  await waitFor(() => expect(said("bob")).toEqual(["第一份的回复"]));
  expect(editor()).toHaveValue("第二份的草稿");
  await openShare(/计划.txt/);
  expect(await within(log()).findByText("第一份的回复")).toBeVisible();
  expect(editor()).toHaveValue("");
});
