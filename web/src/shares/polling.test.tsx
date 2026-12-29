import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { HttpResponse } from "msw";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import type { MemberShare, MemberShareNotification } from "../api.generated";
import {
  memberShare,
  message,
  notice,
  readCursors,
  recipient,
  type SharesOptions,
  sharesHandlers,
} from "../test/handlers/shares";
import { apiError, http, pathOf, server } from "../test/server";
import { SharesPanel } from "./SharesPanel";
import { SharesProvider, useShares } from "./SharesProvider";

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

// tick moves the fake clock by ms, then 200 ms more in small steps, so the
// requests that started get their answers: MSW answers through a socket that
// waits on timers (setImmediate), which are fake here, so a reply takes a few
// steps of the clock. 200 ms is far below the 3 s and 5 s polls.
async function tick(ms = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
  for (let step = 0; step < 20; step++) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
  }
}

const refused = (status: number, code: string) => () => HttpResponse.json(apiError(code), { status });
const unavailable = refused(503, "shares_unavailable");
const unavailableText = "分享服务暂不可用，请稍后重试";

// serve answers the shares. It returns the paths the desktop asks for after
// /api/v1/shares, and the read positions it sends.
function serve(options: SharesOptions = {}) {
  const asked: string[] = [];
  const reads = readCursors();
  const note = ({ request }: { request: Request }) => asked.push(pathOf(request).replace("/api/v1/shares", ""));
  server.events.on("request:start", note);
  onTestFinished(() => server.events.removeListener("request:start", note));
  server.use(...sharesHandlers(options), reads.handler);
  return { asked, reads: reads.sent };
}

function Rail({ onOpen }: { onOpen: () => void }) {
  const { unread } = useShares();
  return (
    <button onClick={onOpen}>
      分享 {unread.received}/{unread.sent}
    </button>
  );
}
// Desk is a desktop whose share window is open unless closed says otherwise,
// in front and not minimized. Its rail counts the unread shares.
function Desk({ userId = "bob", closed = false, inFront = true, minimized = false }) {
  const [open, setOpen] = useState(!closed);
  return (
    <SharesProvider
      userId={userId}
      active={open && inFront}
      windowVisible={open && !minimized}
      onOpen={() => setOpen(true)}
    >
      <Rail onOpen={() => setOpen(true)} />
      {open && <SharesPanel />}
    </SharesProvider>
  );
}

// press clicks the button of that name.
async function press(name: string | RegExp, inside: HTMLElement = document.body) {
  fireEvent.click(within(inside).getByRole("button", { name }));
  await tick();
}
const list = () => screen.getByRole("navigation", { name: "分享列表" });
const files = () => screen.getByRole("region", { name: "分享内容" });
const log = () => screen.getByRole("log", { name: "分享私聊" });
const said = () => Array.from(log().querySelectorAll("article p"), (line) => line.textContent);
// open shows the share window with 计划.txt.
async function open(desk = <Desk />) {
  const view = render(desk);
  await tick();
  await press(/计划.txt/, list());
  return view;
}
const named = (id: string, path: string): MemberShare =>
  memberShare({ id, entries: [{ id: "e1", path, isDir: false, size: 2 }] });

describe("the window", () => {
  it("keeps the pages of the list up to date, and says while it cannot be read", async () => {
    const newest = [named("s2", "新的.txt")];
    let down = true;
    serve();
    server.use(
      http.get("/api/v1/shares", ({ query, response }) => {
        if (down) return response("default").json(apiError("shares_unavailable"), { status: 503 });
        // A share that arrived between two pages moves the last one of the first to the second.
        return query.get("offset") === "100"
          ? response(200).json({ items: [named("s2", "重复.txt"), named("s1", "较早.txt")] })
          : response(200).json({ items: newest, nextOffset: 100 });
      }),
    );
    render(<Desk />);
    await tick();
    expect(screen.getByRole("alert")).toHaveTextContent(unavailableText);
    down = false;
    await tick(5000);
    expect(screen.queryByRole("alert")).toBeNull();
    await press("加载更多");
    newest.unshift(named("s3", "刚到.txt"));
    const names = () =>
      within(list())
        .getAllByText(/\.txt$/)
        .map((name) => name.textContent);
    expect(names()).toEqual(["新的.txt", "较早.txt"]);
    await tick(5000);
    expect(names()).toEqual(["刚到.txt", "新的.txt", "较早.txt"]);
  });

  it("reads a share again until it has it, and records once that it was seen in front", async () => {
    const { asked } = serve({ received: [memberShare()] });
    const views = () => asked.filter((path) => path === "/s1/view").length;
    server.use(
      http.untyped.get("/api/v1/shares/s1", unavailable, { once: true }),
      http.untyped.post("/api/v1/shares/s1/view", refused(429, "share_busy"), { once: true }),
      // Without the saves the rest still goes on.
      http.untyped.get("/api/v1/shares/s1/jobs", unavailable),
    );
    const { rerender } = await open(<Desk inFront={false} />);
    expect(screen.getByRole("alert")).toHaveTextContent(unavailableText);
    await tick(3000);
    expect(files()).toBeVisible();
    expect(views()).toBe(0);
    rerender(<Desk />);
    await tick();
    expect(screen.getByRole("alert")).toHaveTextContent(`${unavailableText}；正在处理的分享任务较多，请稍后重试`);
    expect(views()).toBe(1);
    await tick(3000);
    expect(screen.getByRole("alert").textContent).toBe(unavailableText);
    await tick(9000);
    expect(views()).toBe(2);
  });

  it("reads nothing while minimized but the notices and counts, and all of it again once restored", async () => {
    const { asked } = serve({ received: [memberShare()], messages: () => [message(1, "请看")] });
    const { rerender } = await open();
    rerender(<Desk minimized />);
    await tick();
    asked.length = 0;
    await tick(60_000);
    const desktop = (path: string) => path === "/unread" || path.startsWith("/notifications");
    expect(asked.filter((path) => !desktop(path))).toEqual([]);
    expect(asked.filter((path) => path === "/unread")).toHaveLength(2);
    asked.length = 0;
    rerender(<Desk />);
    await tick();
    expect(asked.toSorted()).toEqual([
      "/s1",
      "/s1/jobs",
      "/s1/messages?recipientId=bob&after=1&limit=100",
      "?direction=received&offset=0&limit=100",
    ]);
  });

  it("shows the next account nothing of the last one", async () => {
    serve({ received: [memberShare()], messages: () => [message(1, "请看")] });
    const { rerender } = await open();
    expect(said()).toEqual(["请看"]);
    rerender(<Desk userId="carol" />);
    expect(screen.queryByText(/计划.txt|请看/)).toBeNull();
  });

  it("shows new messages after those it has, and none once they may not be read", async () => {
    const messages = [message(1, "请看")];
    const { asked } = serve({ received: [memberShare()], messages: () => messages });
    await open();
    messages.push(message(2, "第二页"));
    await tick(3000);
    expect(said()).toEqual(["请看", "第二页"]);
    // The NAS answers so for a share the account may not see.
    server.use(http.untyped.get("/api/v1/shares/s1/messages", refused(404, "share_not_found"), { once: true }));
    await tick(3000);
    expect(said()).toEqual([]);
    expect(screen.getByRole("alert")).toHaveTextContent("找不到这次分享，可能已被删除");
    await tick(3000);
    expect(screen.queryByRole("alert")).toBeNull();
    const starts = asked.flatMap((path) => /messages.*after=(\d+)/.exec(path)?.[1] ?? []);
    expect(starts).toEqual(["0", "1", "2", "0"]);
  });

  it.each([
    { wrong: "fails", answer: unavailable, starts: ["0", "100", "100"] },
    {
      wrong: "misses a message",
      answer: () => HttpResponse.json({ items: [message(102, "102")] }),
      starts: ["0", "100", "0", "100"],
    },
  ])("shows a long conversation once it is whole when a page $wrong", async ({ answer, starts }) => {
    const all = Array.from({ length: 102 }, (_, index) => message(index + 1, `${index + 1}`));
    const read: string[] = [];
    serve({ received: [memberShare()] });
    server.use(
      http.untyped.get("/api/v1/shares/s1/messages", ({ request }) => {
        const after = new URL(request.url).searchParams.get("after")!;
        if (read.push(after) === 2) return answer();
        return HttpResponse.json({ items: all.slice(Number(after), Number(after) + 100) });
      }),
    );
    await open();
    expect(said()).toEqual([]);
    expect(screen.getByRole("alert")).toBeVisible();
    await tick(3000);
    expect(said()).toEqual(all.map(({ text }) => text));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(read).toEqual(starts);
  });

  it.each([
    { where: "in a collapsed chat", hide: () => press("收起私聊"), show: () => press("私聊") },
    { where: "behind a preview", hide: () => press("计划.txt", files()), show: () => press("关闭预览") },
    {
      where: "below the messages on show",
      hide: async () => {
        Object.defineProperty(log(), "scrollHeight", { value: 1000 });
        fireEvent.scroll(log());
      },
      show: () => press("回到最新消息"),
    },
  ])("does not mark a message $where as read, and keeps the draft", async ({ hide, show }) => {
    const messages = [message(1, "请看")];
    const { reads } = serve({ received: [memberShare()], messages: () => messages });
    server.use(http.untyped.get("/api/v1/shares/s1/entries/e1/content", () => new Response("")));
    await open();
    expect(reads).toEqual([{ recipientId: "bob", through: 1 }]);
    fireEvent.change(screen.getByRole("textbox", { name: "回复" }), { target: { value: "草稿" } });
    await hide();
    messages.push(message(2, "第二页"));
    await tick(6000);
    expect(reads).toHaveLength(1);
    await show();
    expect(reads.slice(1)).toEqual([{ recipientId: "bob", through: 2 }]);
    expect(screen.getByRole("textbox", { name: "回复" })).toHaveValue("草稿");
  });

  it.each([
    { receipt: "that was lost until it arrives", answer: () => HttpResponse.error(), sent: 2 },
    { receipt: "that was refused only once", answer: refused(404, "share_not_found"), sent: 1 },
  ])("sends a read receipt $receipt", async ({ answer, sent }) => {
    const { asked } = serve({ received: [memberShare()], messages: () => [message(1, "请看")] });
    server.use(http.untyped.post("/api/v1/shares/s1/read", answer, { once: true }));
    await open();
    expect(screen.getByRole("alert")).toBeVisible();
    await tick(9000);
    expect(asked.filter((path) => path === "/s1/read")).toHaveLength(sent);
  });
});

describe("the notices", () => {
  const cursor = () => localStorage.getItem("anas:shares:notifications:bob");
  const toasts = () => Array.from(document.querySelectorAll("aside[aria-label='分享通知'] strong"), textOf);
  const textOf = (element: Element) => element.closest("button")?.textContent;

  it("passes over those of an absence, page by page, and says when they cannot be read", async () => {
    const notices = Array.from({ length: 101 }, (_, index) => notice(index + 1, { shareId: `s${index}` }));
    const { asked } = serve({ notices });
    let failures = 2;
    server.use(
      http.untyped.get("/api/v1/shares/notifications", ({ request }) =>
        request.url.includes("after=100&") && failures-- > 0 ? unavailable() : undefined,
      ),
    );
    const failure = `分享通知暂不可用：${unavailableText}`;
    const view = render(<Desk closed />);
    await tick();
    expect(screen.getByText(failure)).toBeVisible();
    await press("关闭通知错误");
    expect(screen.queryByText(failure)).toBeNull();
    await tick(5000);
    expect(screen.getByText(failure)).toBeVisible();
    expect(cursor()).toBeNull();
    await tick(5000);
    expect(screen.queryByText(failure)).toBeNull();
    expect(cursor()).toBe("101");
    view.unmount();
    asked.length = 0;
    render(<Desk closed />);
    await tick();
    expect(asked).toContain("/notifications?after=101&limit=100");
    expect(toasts()).toEqual([]);
  });

  it.each([
    { received: 0, says: "1 个发出的分享有新内容", shows: "我发出的分享" },
    { received: 1, says: "1 个收到的分享、1 个发出的分享有新内容", shows: "收到的分享" },
  ])("sums up what is unread, and opens $shows: $says", async (opened) => {
    const carol = { id: "carol", username: "Carol" };
    const toAlice = memberShare({ id: "s2", sender: carol, recipients: [recipient("alice")] });
    const received = opened.received ? [toAlice] : [];
    const sent = [memberShare({ recipients: [recipient("bob", { lastMessage: 2, senderReadThrough: 1 })] })];
    serve({ received, sent, userId: "alice" });
    render(<Desk userId="alice" closed />);
    await tick();
    expect(toasts()).toEqual([`有未读的分享${opened.says}点击查看`]);
    await press(/有未读的分享/);
    const shown = () => screen.getByRole("button", { name: /^(收到的分享|我发出的分享)$/, pressed: true });
    expect(shown()).toHaveAccessibleName(opened.shows);

    // Counts that change while the window is open leave the list the member is reading.
    received.splice(0, 1, ...(opened.received ? [] : [toAlice]));
    await tick(30_000);
    expect(screen.getByRole("button", { name: `分享 ${received.length}/1` })).toBeVisible();
    expect(shown()).toHaveAccessibleName(opened.shows);
  });

  it("tells of new replies and shares, one notice for each talk, and opens what it tells of", async () => {
    const carol = { id: "carol", username: "carol" };
    const recipients = [recipient("bob", { lastMessage: 0 }), recipient("carol", { lastMessage: 0 })];
    const notices: MemberShareNotification[] = [];
    const sent = [memberShare({ recipients })];
    const received = [memberShare({ id: "s2", sender: carol, recipients: [recipient("alice", { lastMessage: 0 })] })];
    const messages = (id: string) => [
      message(1, "先看这页"),
      message(2, `${id} 说好`, carol),
      message(3, "明天见", carol),
    ];
    serve({ received, sent, notices, messages, userId: "alice" });
    // The window behind is so narrow that a conversation is closed unless asked for.
    vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(800);
    render(<Desk userId="alice" inFront={false} />);
    await tick(10_000);
    expect(toasts()).toEqual([]);

    recipients[1].lastMessage = 2;
    const replies = Array.from({ length: 101 }, (_, index) => index + 1);
    notices.push(...replies.map((id) => notice(id, { recipientId: "carol", messageId: 2 })));
    notices.push(notice(102, { shareId: "s2", recipientId: "alice", kind: "share" }));
    await tick(5000);
    expect(toasts()).toEqual(["Ccarol 分享了文件计划.txt点击查看", "Ccarol 回复了你101 条carol 说好点击查看"]);
    expect(screen.getByRole("button", { name: "分享 1/1" })).toBeVisible();
    // A later reply joins the notice of its talk, which moves up.
    notices.push(notice(103, { recipientId: "carol", messageId: 3 }));
    await tick(5000);
    expect(toasts()).toEqual(["Ccarol 回复了你102 条明天见点击查看", "Ccarol 分享了文件计划.txt点击查看"]);
    // The pointer holds a notice, which else goes after ten seconds.
    fireEvent.pointerEnter(screen.getByText("明天见"));
    await tick(10_000);
    expect(toasts()).toEqual(["Ccarol 回复了你102 条明天见点击查看"]);
    await press(/回复了你/);
    expect(toasts()).toEqual([]);
    expect(said()).toEqual(["先看这页", "carol 说好", "明天见"]);
    expect(screen.getByRole("heading", { name: "计划.txt" })).toBeVisible();
  });

  it("shows the last three notices, and closes one or all", async () => {
    const notices: MemberShareNotification[] = [];
    // Shares that cannot be read are told of in plain words.
    serve({ notices });
    render(<Desk closed />);
    await tick();
    notices.push(...[1, 2, 3, 4].map((id) => notice(id, { shareId: `gone${id}`, kind: "share" })));
    await tick(5000);
    expect(toasts()).toEqual(Array(3).fill("收到新的文件分享点击查看"));
    expect(screen.getByRole("button", { name: "还有 1 条提醒" })).toBeVisible();
    fireEvent.click(screen.getAllByRole("button", { name: "关闭分享通知" })[0]);
    expect(toasts()).toHaveLength(3);
    expect(screen.queryByRole("button", { name: /条提醒/ })).toBeNull();
    notices.push(notice(5, { shareId: "gone5", kind: "share" }));
    await tick(5000);
    await press("全部关闭");
    expect(toasts()).toEqual([]);
  });

  it("does not tell of a reply in the conversation in front, but does of another or behind a window", async () => {
    const notices: MemberShareNotification[] = [];
    const sent = [memberShare({ recipients: [recipient("bob"), recipient("carol")] })];
    const messages = (id: string) => [message(1, `${id} 说好`, { id, username: id })];
    serve({ sent, notices, messages, userId: "alice" });
    // The unread reply opens the sent shares, and the first conversation.
    render(<Desk userId="alice" closed />);
    await tick(10_000);
    await press(/^分享 /);
    await press(/计划.txt/, list());
    notices.push(notice(1, { messageId: 1 }));
    await tick(5000);
    expect(toasts()).toEqual([]);
    notices.push(notice(2, { recipientId: "carol", messageId: 1 }));
    await tick(5000);
    expect(toasts()).toEqual(["Ccarol 回复了你carol 说好点击查看"]);
    await press("收起私聊");
    notices.push(notice(3, { messageId: 1 }));
    await tick(5000);
    expect(toasts()).toEqual(["Bbob 回复了你bob 说好点击查看", "Ccarol 回复了你carol 说好点击查看"]);
  });

  it("waits while the page is hidden, and reads at once when it shows", async () => {
    const page = (state: DocumentVisibilityState) => {
      Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
      act(() => void document.dispatchEvent(new Event("visibilitychange")));
    };
    onTestFinished(() => page("visible"));
    page("hidden");
    const { asked } = serve();
    render(<Desk closed />);
    await tick(30_000);
    expect(asked).toEqual([]);
    page("visible");
    await tick();
    expect(asked.toSorted()).toEqual(["/notifications?after=0&limit=100", "/unread"]);
    page("hidden");
    await tick(30_000);
    expect(asked).toHaveLength(2);
    page("visible");
    await tick();
    expect(asked).toHaveLength(4);
  });
});
