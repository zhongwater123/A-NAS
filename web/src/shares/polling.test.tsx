import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { HttpResponse } from "msw";
import type { ReactNode } from "react";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";

import { deferred } from "../test/deferred";
import { memberShare, notice, readCursors, sharesHandlers } from "../test/handlers/shares";
import { apiError, http, server } from "../test/server";
import type { Share } from "./api";
import { useThread } from "./Conversation";
import { sharesQueryClient, threadKey } from "./queries";
import { SharesPanel } from "./SharesPanel";
import { SharesProvider, useShares } from "./SharesProvider";

afterEach(() => {
  vi.useRealTimers();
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

function page(state: DocumentVisibilityState) {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

// paths records the path of each request the test makes from here on.
function paths() {
  const seen: string[] = [];
  const track = ({ request }: { request: Request }) => seen.push(new URL(request.url).pathname);
  server.events.on("request:start", track);
  onTestFinished(() => server.events.removeListener("request:start", track));
  return seen;
}

// queries gives a hook the query client SharesProvider gives the window.
function queries(client = sharesQueryClient()) {
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
}

const message = (id: number, recipient = "bob") => ({
  id,
  sender: { id: recipient, username: recipient },
  text: `${recipient}-${id}`,
  createdAt: "2026-10-20T00:00:00Z",
});

it("resumes a conversation from its last message across polls, refreshes and visibility changes", async () => {
  vi.useFakeTimers();
  const requests: { recipient: string; after: number }[] = [];
  let newest = 2;
  server.use(
    http.get("/api/v1/shares/{shareId}/messages", ({ request, response }) => {
      const url = new URL(request.url);
      const after = Number(url.searchParams.get("after"));
      const recipient = url.searchParams.get("recipientId") ?? "bob";
      requests.push({ recipient, after });
      return response(200).json({
        items: Array.from({ length: newest }, (_, index) => message(index + 1, recipient)).filter(
          (item) => item.id > after,
        ),
      });
    }),
  );
  const client = sharesQueryClient();
  const { result, rerender } = renderHook(({ recipient, visible }) => useThread("s1", recipient, visible), {
    initialProps: { recipient: "bob", visible: true },
    wrapper: queries(client),
  });
  await tick();
  expect(result.current.messages.map((item) => item.id)).toEqual([1, 2]);
  const firstMessage = result.current.messages[0];
  newest = 3;
  await tick(3000);
  expect(requests.at(-1)).toEqual({ recipient: "bob", after: 2 });
  expect(result.current.messages.map((item) => item.id)).toEqual([1, 2, 3]);
  expect(result.current.messages[0]).toBe(firstMessage);
  const unchanged = result.current.messages;
  // A sent reply reads the conversation again this way.
  act(() => void client.invalidateQueries({ queryKey: threadKey("s1", "bob"), exact: true }));
  await tick();
  expect(requests.at(-1)).toEqual({ recipient: "bob", after: 3 });
  expect(result.current.messages).toBe(unchanged);
  rerender({ recipient: "bob", visible: false });
  const count = requests.length;
  await tick(9000);
  expect(requests).toHaveLength(count);
  rerender({ recipient: "bob", visible: true });
  await tick();
  expect(requests.at(-1)).toEqual({ recipient: "bob", after: 3 });
  rerender({ recipient: "carol", visible: true });
  expect(result.current.messages).toEqual([]);
  await tick();
  expect(requests.at(-1)).toEqual({ recipient: "carol", after: 0 });
  expect(result.current.messages.every((item) => item.sender.id === "carol")).toBe(true);
});

it("stops mounted share-window requests when minimized and refreshes on restore", async () => {
  vi.useFakeTimers();
  const share: Share = {
    id: "s1",
    sender: { id: "alice", username: "Alice" },
    status: "published",
    createdAt: "2026-10-20T00:00:00Z",
    expiresAt: "2099-01-01T00:00:00Z",
    preparedBytes: 2,
    entries: [{ id: "e1", path: "计划.txt", isDir: false, size: 2 }],
    recipients: [{ userId: "bob", readThrough: 0, senderReadThrough: 0, lastMessage: 1, saved: false, savedFiles: 0 }],
  };
  const requests: string[] = [];
  server.use(...sharesHandlers({ received: [share], messages: () => [message(1)] }), readCursors().handler);
  const track = ({ request }: { request: Request }) => requests.push(request.url);
  server.events.on("request:start", track);
  onTestFinished(() => server.events.removeListener("request:start", track));
  const panel = (visible: boolean) => (
    <SharesProvider userId="bob" active={false} windowVisible={visible} onOpen={() => undefined}>
      <SharesPanel />
    </SharesProvider>
  );
  const { rerender } = render(panel(true));
  await tick();
  fireEvent.click(screen.getByRole("button", { name: /计划.txt/ }));
  await tick();
  expect(requests.some((url) => url.includes("/messages?"))).toBe(true);
  rerender(panel(false));
  await tick();
  requests.length = 0;
  await tick(60_000);
  // Desktop notifications and the rail's count remain available while the window is closed.
  expect(requests.filter((url) => !url.includes("/notifications") && !url.endsWith("/unread"))).toEqual([]);
  expect(requests.filter((url) => url.endsWith("/unread"))).toHaveLength(2);
  rerender(panel(true));
  await tick();
  expect(requests.some((url) => url.endsWith("/s1"))).toBe(true);
  expect(requests.some((url) => url.includes("/messages?") && url.includes("after=1"))).toBe(true);
});

it("retries a failed page without dropping history or skipping messages", async () => {
  vi.useFakeTimers();
  const cursors: number[] = [];
  let fail = true;
  server.use(
    http.get("/api/v1/shares/{shareId}/messages", ({ query, response }) => {
      const after = Number(query.get("after"));
      cursors.push(after);
      if (after === 100 && fail) return response("default").json(apiError("unavailable"), { status: 503 });
      return response(200).json({
        items: Array.from({ length: 102 }, (_, index) => message(index + 1))
          .filter((item) => item.id > after)
          .slice(0, 100),
      });
    }),
  );
  const { result } = renderHook(() => useThread("s1", "bob"), { wrapper: queries() });
  await tick();
  expect(cursors).toEqual([0, 100]);
  expect(result.current.loaded).toBe(false);
  expect(result.current.messages).toEqual([]);
  fail = false;
  await tick(3000);
  expect(cursors).toEqual([0, 100, 100]);
  expect(result.current.messages.map((item) => item.id)).toEqual(Array.from({ length: 102 }, (_, index) => index + 1));
  await tick(3000);
  expect(cursors.at(-1)).toBe(102);
  expect(result.current.messages).toHaveLength(102);
});

it("resumes after the pages a transient failure kept, also after the window was minimized", async () => {
  vi.useFakeTimers();
  const cursors: number[] = [];
  let fail = true;
  server.use(
    http.get("/api/v1/shares/{shareId}/messages", ({ query, response }) => {
      const after = Number(query.get("after"));
      cursors.push(after);
      if (after === 100 && fail) return response("default").json(apiError("unavailable"), { status: 503 });
      return response(200).json({ items: pageAfter(after, 102) });
    }),
  );
  const client = sharesQueryClient();
  const { result, rerender } = renderHook(({ visible }) => useThread("s1", "bob", visible), {
    initialProps: { visible: true },
    wrapper: queries(client),
  });
  await tick();
  expect(cursors).toEqual([0, 100]);
  // The kept page belongs to the thread's query, but is neither shown nor read.
  expect(client.getQueryData<{ pending?: unknown[] }>(threadKey("s1", "bob"))?.pending).toHaveLength(100);
  expect(result.current.messages).toEqual([]);
  expect(result.current.loaded).toBe(false);
  expect(result.current.error).toBeTruthy();
  rerender({ visible: false });
  fail = false;
  await tick(9000);
  expect(cursors).toEqual([0, 100]);
  rerender({ visible: true });
  await tick();
  expect(cursors).toEqual([0, 100, 100]);
  expect(result.current.messages.map((item) => item.id)).toEqual(Array.from({ length: 102 }, (_, index) => index + 1));
  expect(result.current.error).toBe("");
});

it("cancels and forgets an unfinished visit when the window is minimized", async () => {
  vi.useFakeTimers();
  const cursors: number[] = [];
  const tail = deferred();
  let held: AbortSignal | undefined;
  server.use(
    http.get("/api/v1/shares/{shareId}/messages", async ({ query, request, response }) => {
      const after = Number(query.get("after"));
      cursors.push(after);
      if (after === 100 && !held) {
        held = request.signal;
        await tail.promise;
      }
      return response(200).json({ items: pageAfter(after, 102) });
    }),
  );
  const { result, rerender } = renderHook(({ visible }) => useThread("s1", "bob", visible), {
    initialProps: { visible: true },
    wrapper: queries(),
  });
  try {
    await tick();
    expect(cursors).toEqual([0, 100]);
    expect(result.current.loaded).toBe(false);
    expect(result.current.messages).toEqual([]);
    rerender({ visible: false });
    await tick(9000);
    expect(held?.aborted).toBe(true);
    expect(cursors).toEqual([0, 100]);
    expect(result.current.loaded).toBe(false);
    rerender({ visible: true });
    await tick();
    expect(cursors).toEqual([0, 100, 0, 100]);
    expect(result.current.messages.map((item) => item.id)).toEqual(
      pageAfter(0, 100)
        .concat(pageAfter(100, 102))
        .map((item) => item.id),
    );
    const settled = result.current.messages;
    tail.resolve();
    await tick();
    expect(result.current.messages).toBe(settled);
  } finally {
    tail.resolve();
  }
});

it.each([401, 403, 404] as const)(
  "loses the committed and staged cursors after a current %i denial",
  async (status) => {
    vi.useFakeTimers();
    const cursors: number[] = [];
    let stage: "initial" | "catchup" | "recovered" = "initial";
    server.use(
      http.get("/api/v1/shares/{shareId}/messages", ({ query, response }) => {
        const after = Number(query.get("after"));
        cursors.push(after);
        if (stage === "initial") return response(200).json({ items: [message(1)] });
        if (stage === "catchup") {
          if (after === 101) return response("default").json(apiError("share_not_found"), { status });
          return response(200).json({ items: pageAfter(after, 103) });
        }
        return response(200).json({ items: [] });
      }),
    );
    const { result } = renderHook(() => useThread("s1", "bob"), { wrapper: queries() });
    await tick();
    expect(result.current.messages.map((item) => item.id)).toEqual([1]);
    stage = "catchup";
    await tick(3000);
    expect(cursors).toEqual([0, 1, 101]);
    expect(result.current.error).toBeTruthy();
    expect(result.current.loaded).toBe(false);
    expect(result.current.messages).toEqual([]);
    stage = "recovered";
    await tick(3000);
    expect(cursors).toEqual([0, 1, 101, 0]);
    expect(result.current.error).toBe("");
    expect(result.current.loaded).toBe(true);
    expect(result.current.messages).toEqual([]);
  },
);

it.each([
  { name: "repeats the cursor", ids: [100] },
  { name: "skips a message", ids: [102] },
  { name: "reorders new IDs", ids: [102, 101] },
])("does not publish or retain a batch when a 200 page $name", async ({ ids }) => {
  vi.useFakeTimers();
  const cursors: number[] = [];
  let malformed = true;
  server.use(
    http.get("/api/v1/shares/{shareId}/messages", ({ query, response }) => {
      const after = Number(query.get("after"));
      cursors.push(after);
      return response(200).json({
        items: malformed && after === 100 ? ids.map((id) => message(id)) : pageAfter(after, 102),
      });
    }),
  );
  const { result } = renderHook(() => useThread("s1", "bob"), { wrapper: queries() });
  await tick();
  expect(cursors).toEqual([0, 100]);
  expect(result.current.error).toBeTruthy();
  expect(result.current.messages).toEqual([]);
  expect(result.current.loaded).toBe(false);
  malformed = false;
  await tick(3000);
  expect(cursors).toEqual([0, 100, 0, 100]);
  expect(result.current.messages.map((item) => item.id)).toEqual(Array.from({ length: 102 }, (_, index) => index + 1));
});

function pageAfter(after: number, latest: number) {
  return Array.from({ length: Math.min(100, Math.max(0, latest - after)) }, (_, index) => message(after + index + 1));
}

it("refreshes desktop unread counts with the share window closed and no new notifications", async () => {
  vi.useFakeTimers();
  let unread = true;
  let reads = 0;
  server.use(...sharesHandlers());
  server.use(
    http.get("/api/v1/shares/unread", ({ response }) => {
      reads++;
      return response(200).json({ received: unread ? 1 : 0, sent: 0 });
    }),
  );
  function Badge() {
    return <output>{useShares().unread.received}</output>;
  }
  render(
    <SharesProvider userId="bob" active={false} windowVisible={false} onOpen={() => undefined}>
      <Badge />
    </SharesProvider>,
  );
  await tick();
  expect(screen.getByRole("status").textContent).toBe("1");
  unread = false;
  await tick(30_000);
  expect(screen.getByRole("status").textContent).toBe("0");
  const before = reads;
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
  try {
    await tick(30_000);
    expect(reads).toBe(before);
  } finally {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  }
});

it("does not render share-window consumers when only a toast is dismissed", async () => {
  vi.useFakeTimers();
  let count = 1;
  server.use(...sharesHandlers());
  server.use(http.get("/api/v1/shares/unread", ({ response }) => response(200).json({ received: count, sent: 0 })));
  const renders = vi.fn();
  function Badge() {
    const { unread } = useShares();
    renders(unread.received);
    return <output>{unread.received}</output>;
  }
  render(
    <SharesProvider userId="bob" active={false} windowVisible={false} onOpen={() => undefined}>
      <Badge />
    </SharesProvider>,
  );
  await tick();
  const close = screen.getByRole("button", { name: "关闭分享通知" });
  renders.mockClear();
  fireEvent.click(close);
  expect(screen.queryByRole("button", { name: "关闭分享通知" })).not.toBeInTheDocument();
  expect(renders).not.toHaveBeenCalled();
  count = 2;
  await tick(30_000);
  expect(screen.getByRole("status")).toHaveTextContent("2");
  expect(renders).toHaveBeenLastCalledWith(2);
});

it("keeps the last unread counts when the server answers counts outside the contract", async () => {
  vi.useFakeTimers();
  let malformed = false;
  server.use(...sharesHandlers());
  server.use(
    // The contract has a number where the second answer has an object, which
    // the rail would try to render.
    http.untyped.get(`${window.location.origin}/api/v1/shares/unread`, () =>
      HttpResponse.json(malformed ? { received: { count: 2 }, sent: 0 } : { received: 1, sent: 0 }),
    ),
  );
  function Badge() {
    return <output>{useShares().unread.received}</output>;
  }
  render(
    <SharesProvider userId="bob" active={false} windowVisible={false} onOpen={() => undefined}>
      <Badge />
    </SharesProvider>,
  );
  await tick();
  expect(screen.getByRole("status").textContent).toBe("1");
  malformed = true;
  await tick(30_000);
  expect(screen.getByRole("status").textContent).toBe("1");
});

it("reads the open share and its save jobs again at once when the shares change", async () => {
  vi.useFakeTimers();
  server.use(...sharesHandlers({ received: [memberShare()] }));
  function Refresh() {
    const { refresh } = useShares();
    return <button onClick={() => refresh()}>重新读取</button>;
  }
  render(
    <SharesProvider userId="bob" active={false} onOpen={() => undefined}>
      <SharesPanel />
      <Refresh />
    </SharesProvider>,
  );
  await tick();
  fireEvent.click(screen.getByRole("button", { name: /计划.txt/ }));
  await tick();
  const requests = paths();
  fireEvent.click(screen.getByRole("button", { name: "重新读取" }));
  // Well inside the three seconds the share's own poll waits.
  await tick();
  expect(requests).toContain("/api/v1/shares/s1");
  expect(requests).toContain("/api/v1/shares/s1/jobs");
});

it("sends a share's view receipt once, from the window in front, and again after a failed one", async () => {
  vi.useFakeTimers();
  let views = 0;
  let fail = true;
  server.use(...sharesHandlers({ received: [memberShare()] }));
  server.use(
    http.post("/api/v1/shares/{shareId}/view", ({ response }) => {
      views++;
      return fail
        ? response("default").json(apiError("shares_unavailable"), { status: 503 })
        : response(200).json(memberShare());
    }),
  );
  const panel = (active: boolean) => (
    <SharesProvider userId="bob" active={active} onOpen={() => undefined}>
      <SharesPanel />
    </SharesProvider>
  );
  const { rerender } = render(panel(false));
  await tick();
  fireEvent.click(screen.getByRole("button", { name: /计划.txt/ }));
  await tick(3000);
  expect(views).toBe(0);
  rerender(panel(true));
  await tick();
  expect(views).toBe(1);
  expect(screen.getByText("分享服务暂不可用，请稍后重试")).toBeTruthy();
  fail = false;
  await tick(3000);
  expect(views).toBe(2);
  expect(screen.queryByText("分享服务暂不可用，请稍后重试")).toBeNull();
  await tick(9000);
  expect(views).toBe(2);
});

it("starts desktop reads only when the page becomes visible and pauses them when hidden", async () => {
  vi.useFakeTimers();
  page("hidden");
  onTestFinished(() => page("visible"));
  server.use(...sharesHandlers());
  const seen = paths();
  const counts = () =>
    ["notifications", "unread"].map((name) => seen.filter((p) => p === `/api/v1/shares/${name}`).length);
  render(
    <SharesProvider userId="bob" active={false} onOpen={() => undefined}>
      <div />
    </SharesProvider>,
  );
  await tick(30_000);
  expect(counts()).toEqual([0, 0]);
  page("visible");
  await tick();
  expect(counts()).toEqual([1, 1]);
  page("hidden");
  await tick(30_000);
  expect(counts()).toEqual([1, 1]);
  page("visible");
  await tick();
  expect(counts()).toEqual([2, 2]);
});

it("replays an interrupted notice page from the committed cursor when the page returns", async () => {
  vi.useFakeTimers();
  onTestFinished(() => page("visible"));
  const key = "anas:shares:notifications:bob";
  const requests: number[] = [];
  let releasePage!: () => void;
  const pending = new Promise<void>((resolve) => {
    releasePage = resolve;
  });
  const items = Array.from({ length: 102 }, (_, i) => notice(i + 1, { messageId: i + 1 }));
  server.use(...sharesHandlers());
  server.use(
    http.get("/api/v1/shares/notifications", async ({ query, response }) => {
      const after = Number(query.get("after"));
      requests.push(after);
      if (after === 0) return response(200).json({ items: items.slice(0, 1) });
      await pending;
      return response(200).json({ items: items.slice(after, after + 100) });
    }),
  );
  render(
    <SharesProvider userId="bob" active={false} onOpen={() => undefined}>
      <div />
    </SharesProvider>,
  );
  await tick();
  expect(localStorage.getItem(key)).toBe("1");
  await tick(5000);
  expect(requests).toEqual([0, 1]);
  page("hidden");
  releasePage();
  await tick(5000);
  expect(requests).toEqual([0, 1]);
  expect(localStorage.getItem(key)).toBe("1");
  expect(screen.queryByLabelText("关闭分享通知")).toBeNull();
  page("visible");
  await tick();
  expect(requests).toEqual([0, 1, 1, 101]);
  expect(localStorage.getItem(key)).toBe("102");
  expect(screen.getByText("101 条")).toBeTruthy();
});

it("shows a failed notice read until it is closed or a read succeeds, and again when the next one fails", async () => {
  vi.useFakeTimers();
  let fail = true;
  server.use(...sharesHandlers());
  server.use(
    http.get("/api/v1/shares/notifications", ({ response }) =>
      fail
        ? response("default").json(apiError("shares_unavailable"), { status: 503 })
        : response(200).json({ items: [] }),
    ),
  );
  render(
    <SharesProvider userId="bob" active={false} onOpen={() => undefined}>
      <div />
    </SharesProvider>,
  );
  const failure = "分享通知暂不可用：分享服务暂不可用，请稍后重试";
  await tick();
  expect(screen.getByText(failure)).toBeTruthy();
  fireEvent.click(screen.getByLabelText("关闭通知错误"));
  expect(screen.queryByText(failure)).toBeNull();
  await tick(5000);
  expect(screen.getByText(failure)).toBeTruthy();
  fail = false;
  await tick(5000);
  expect(screen.queryByText(failure)).toBeNull();
});

it("counts every notice of a long absence in its conversation's one toast", async () => {
  vi.useFakeTimers();
  let notices: ReturnType<typeof notice>[] = [];
  // No list holds s1 or s2, so the toasts keep their plain wording.
  server.use(...sharesHandlers());
  server.use(
    http.get("/api/v1/shares/notifications", ({ query, response }) => {
      const after = Number(query.get("after"));
      return response(200).json({ items: notices.filter((item) => item.id > after).slice(0, 100) });
    }),
  );
  render(
    <SharesProvider userId="bob" active={false} onOpen={() => undefined}>
      <div />
    </SharesProvider>,
  );
  await tick();
  notices = [
    ...Array.from({ length: 101 }, (_, index) => notice(index + 1, { messageId: index + 1 })),
    notice(102, { shareId: "s2", kind: "share" }),
  ];
  await tick(5000);
  expect(screen.getAllByLabelText("关闭分享通知")).toHaveLength(2);
  expect(screen.getByText("101 条")).toBeTruthy();
  expect(localStorage.getItem("anas:shares:notifications:bob")).toBe("102");
});

it("reads the notice backlog again after a failed page, still without a toast for each notice", async () => {
  vi.useFakeTimers();
  let fail = true;
  const key = "anas:shares:notifications:bob";
  server.use(
    ...sharesHandlers({
      notices: Array.from({ length: 101 }, (_, index) => notice(index + 1, { shareId: `s${index}`, kind: "share" })),
    }),
  );
  server.use(
    // The second page fails once; the others pass on to sharesHandlers.
    http.get("/api/v1/shares/notifications", ({ query, response }) => {
      if (!fail || query.get("after") !== "100") return;
      fail = false;
      return response("default").json(apiError("shares_unavailable"), { status: 503 });
    }),
  );
  render(
    <SharesProvider userId="bob" active={false} onOpen={() => undefined}>
      <div />
    </SharesProvider>,
  );
  await tick();
  expect(screen.getByText(/分享通知暂不可用/)).toBeTruthy();
  expect(localStorage.getItem(key)).toBeNull();
  await tick(5000);
  expect(localStorage.getItem(key)).toBe("101");
  expect(screen.queryByText(/分享通知暂不可用/)).toBeNull();
  expect(screen.queryByLabelText("关闭分享通知")).toBeNull();
});
