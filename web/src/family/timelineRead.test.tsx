import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import type { FamilyRecordInput, FamilyRecordPage } from "../api.generated";
import { session } from "../test/fixtures";
import { familyHandlers, familyRecord } from "../test/handlers/family";
import { http, server } from "../test/server";
import { FamilyPanel } from "./FamilyPanel";

const recordsPath = "/api/v1/family/babies/{babyId}/records";
const title = (id: number) => `合成日志 ${id}`;
// Entry animation waits for actual viewport intersection; here we assert the
// mounted text and its order, not the layout/opacity animation in jsdom.
const textEntry = { selector: "blockquote" };
const newText = "合成的新日志";
const moreName = /^更早的记录$/;

// The actual channel's menus and scroll-triggered entry headings use these
// browser interfaces. These cases only create and render text journal entries.
beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  globalThis.IntersectionObserver ??= class {
    readonly root = null;
    readonly rootMargin = "";
    readonly thresholds = [];
    readonly scrollMargin = "";
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() {
      return [];
    }
  };
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.releasePointerCapture ??= () => undefined;
  Element.prototype.scrollIntoView ??= () => undefined;
});

const getRandomValues = crypto.getRandomValues.bind(crypto);
beforeEach(() => {
  vi.stubGlobal("crypto", { getRandomValues });
  setSession(session({ id: "user:mom", username: "mom", role: "member" }));
});
afterEach(() => {
  setSession();
  vi.unstubAllGlobals();
});

function mountTimeline(
  intercept?: (cursor: string, response: Response, signal: AbortSignal) => Response | Promise<Response>,
) {
  const originals = Array.from({ length: 62 }, (_, index) =>
    familyRecord({
      id: `entry-${index + 1}`,
      text: title(index + 1),
      occurredOn: new Date(Date.UTC(2026, 9, 28 - index)).toISOString().slice(0, 10),
      authorId: "user:mom",
      authorName: "mom",
    }),
  );
  const written = familyRecord({
    id: "entry-new",
    text: newText,
    occurredOn: "2026-10-29",
    authorId: "user:mom",
    authorName: "mom",
  });
  const reads: string[] = [];
  const posts: FamilyRecordInput[] = [];
  server.use(
    http.get(recordsPath, ({ request }) => {
      const cursor = new URL(request.url).searchParams.get("cursor") ?? "HEAD";
      reads.push(cursor);
      const records = posts.length ? [written, ...originals] : originals;
      const from = cursor === "HEAD" ? 0 : records.findIndex(({ id }) => id === cursor) + 1;
      const items = records.slice(from, from + 30);
      const after = from + items.length;
      const reply = Response.json({
        records: items,
        next: after < records.length ? items.at(-1)?.id : undefined,
      } satisfies FamilyRecordPage);
      return intercept?.(cursor, reply, request.signal) ?? reply;
    }),
    http.post(recordsPath, async ({ request, response }) => {
      posts.push(await request.json());
      return response(201).json(written);
    }),
    ...familyHandlers(),
  );
  render(<FamilyPanel userId="user:mom" onShowPhoto={vi.fn()} />);
  return { reads, posts };
}

function holdPage() {
  let staged: Response | undefined;
  let resolve: (response: Response) => void = () => undefined;
  const pending = new Promise<Response>((done) => {
    resolve = done;
  });
  return {
    signal: undefined as AbortSignal | undefined,
    stage(response: Response, signal: AbortSignal) {
      staged = response;
      this.signal = signal;
      return pending;
    },
    release(response = staged) {
      if (!response) throw new Error("页读取尚未到达");
      resolve(response);
    },
  };
}

function fail(status = 503) {
  return Response.json({ error: { code: status === 503 ? "unavailable" : "forbidden" } }, { status });
}

async function loadSecondPage() {
  await userEvent.click(await screen.findByRole("button", { name: moreName }));
  expect(await screen.findByText(title(60), textEntry)).toBeInTheDocument();
}

async function saveJournal() {
  const line = await screen.findByRole("textbox", { name: "写日志" });
  await userEvent.click(line);
  fireEvent.change(line, { target: { value: newText } });
  await userEvent.click(screen.getByRole("button", { name: /^保存$/ }));
  expect(await screen.findByText("日志已保存")).toBeVisible();
}

function expectOriginals(count: number) {
  const visible = screen.getAllByText(/^合成日志 \d+$/, textEntry);
  expect(visible.map((entry) => entry.textContent)).toEqual(
    Array.from({ length: count }, (_, index) => title(index + 1)),
  );
}

describe("家庭日志时间线读取", () => {
  it("after a confirmed journal, drops the old tail read and replays only the two previously settled pages", async () => {
    const oldTail = holdPage();
    const { reads, posts } = mountTimeline((cursor, reply, signal) =>
      cursor === "entry-60" ? oldTail.stage(reply, signal) : reply,
    );
    await loadSecondPage();
    const more = screen.getByRole("button", { name: moreName });
    act(() => {
      fireEvent.click(more);
      fireEvent.click(more);
    });
    await waitFor(() => expect(reads).toEqual(["HEAD", "entry-30", "entry-60"]));

    await saveJournal();
    expect(await screen.findByText(newText, textEntry)).toBeInTheDocument();
    expect(reads).toEqual(["HEAD", "entry-30", "entry-60", "HEAD", "entry-29"]);
    expect(oldTail.signal?.aborted).toBe(true);
    await act(async () => oldTail.release());
    expectOriginals(59);

    await userEvent.click(screen.getByRole("button", { name: moreName }));
    expect(await screen.findByText(title(62), textEntry)).toBeInTheDocument();
    expectOriginals(62);
    expect(reads).toEqual(["HEAD", "entry-30", "entry-60", "HEAD", "entry-29", "entry-59"]);
    expect(posts).toEqual([expect.objectContaining({ kind: "journal", text: newText })]);
  });

  it("retains a settled three-page depth without requesting beyond the new last page", async () => {
    const { reads, posts } = mountTimeline();
    await loadSecondPage();
    await userEvent.click(screen.getByRole("button", { name: moreName }));
    expect(await screen.findByText(title(62), textEntry)).toBeInTheDocument();
    await saveJournal();
    expect(await screen.findByText(newText, textEntry)).toBeInTheDocument();
    expectOriginals(62);
    expect(reads).toEqual(["HEAD", "entry-30", "entry-60", "HEAD", "entry-29", "entry-59"]);
    expect(posts).toHaveLength(1);
    expect(screen.queryByRole("button", { name: moreName })).toBeNull();
  });

  it.each(["HEAD", "entry-29"])(
    "keeps both trusted pages if a replay fails at %s; retry does not save again",
    async (failureCursor) => {
      let refreshed = false;
      let failed = false;
      const { reads, posts } = mountTimeline((cursor, reply) => {
        if (cursor === "HEAD" && posts.length) refreshed = true;
        if (refreshed && cursor === failureCursor && !failed) {
          failed = true;
          return fail();
        }
        return reply;
      });
      await loadSecondPage();
      await saveJournal();
      const retry = await screen.findByRole("button", { name: "重新读取时间线" });
      expectOriginals(60);
      expect(screen.queryByText(newText, textEntry)).toBeNull();
      expect(screen.queryByRole("button", { name: moreName })).toBeNull();
      expect(posts).toHaveLength(1);

      await userEvent.click(retry);
      expect(await screen.findByText(newText, textEntry)).toBeInTheDocument();
      expectOriginals(59);
      expect(reads.slice(-2)).toEqual(["HEAD", "entry-29"]);
      expect(posts).toHaveLength(1);
    },
  );

  it("distinguishes an unavailable first page and a failed continuation, each with read-only retry", async () => {
    const failed = new Set<string>();
    const { reads, posts } = mountTimeline((cursor, reply) => {
      if (["HEAD", "entry-30"].includes(cursor) && !failed.has(cursor)) {
        failed.add(cursor);
        return fail();
      }
      return reply;
    });

    await userEvent.click(await screen.findByRole("button", { name: "重新读取时间线" }));
    await userEvent.click(await screen.findByRole("button", { name: moreName }));
    const retry = await screen.findByRole("button", { name: "重新读取更早的记录" });
    expectOriginals(30);
    await userEvent.click(retry);
    expect(await screen.findByText(title(60), textEntry)).toBeInTheDocument();
    expectOriginals(60);
    expect(reads).toEqual(["HEAD", "HEAD", "entry-30", "entry-30"]);
    expect(posts).toEqual([]);
  });

  it("reads the failed page again when a month is chosen, and forgets the month if that fails too", async () => {
    let failures = 2;
    const { reads } = mountTimeline((cursor, reply) => (cursor === "entry-30" && failures-- > 0 ? fail() : reply));
    await userEvent.click(await screen.findByRole("button", { name: moreName }));
    const retryName = "重新读取更早的记录";
    await screen.findByRole("button", { name: retryName });

    fireEvent.keyDown(screen.getByRole("slider", { name: "按月龄跳转" }), { key: "ArrowDown" });
    await waitFor(() => expect(reads).toEqual(["HEAD", "entry-30", "entry-30"]));
    await waitFor(() => expect(screen.getByRole("button", { name: retryName })).toBeEnabled());

    // Every record is of a newer month: a jump still waiting would read on.
    await userEvent.click(screen.getByRole("button", { name: retryName }));
    expect(await screen.findByText(title(60), textEntry)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: moreName })).toBeEnabled());
    expect(reads).toEqual(["HEAD", "entry-30", "entry-30", "entry-30"]);
  });

  it("goes on to the chosen month once the failed page is read", async () => {
    let failed = false;
    const { reads } = mountTimeline((cursor, reply) => {
      if (cursor !== "entry-30" || failed) return reply;
      failed = true;
      return fail();
    });
    await userEvent.click(await screen.findByRole("button", { name: moreName }));
    await screen.findByRole("button", { name: "重新读取更早的记录" });
    fireEvent.keyDown(screen.getByRole("slider", { name: "按月龄跳转" }), { key: "ArrowDown" });
    expect(await screen.findByText(title(62), textEntry)).toBeInTheDocument();
    expect(reads).toEqual(["HEAD", "entry-30", "entry-30", "entry-60"]);
  });

  it.each([403, 404])(
    "retires history and its open text editor when a continuation denies access (%s)",
    async (status) => {
      const denied = holdPage();
      const { reads, posts } = mountTimeline((cursor, reply, signal) =>
        cursor === "entry-30" ? denied.stage(reply, signal) : reply,
      );
      await userEvent.click(await screen.findByRole("button", { name: moreName }));
      await waitFor(() => expect(reads).toEqual(["HEAD", "entry-30"]));

      const row = screen.getAllByRole("article").find((entry) => within(entry).queryByText(title(1), textEntry));
      if (!row) throw new Error("首条日志不存在");
      await userEvent.click(within(row).getByRole("button", { name: "更多操作" }));
      await userEvent.click(await screen.findByRole("menuitem", { name: "编辑" }));
      const dialog = await screen.findByRole("dialog", { name: "编辑日志" });
      expect(within(dialog).getByRole("textbox", { name: "内容" })).toHaveValue(title(1));

      await act(async () => denied.release(fail(status)));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "编辑日志" })).toBeNull());
      expect(screen.queryByText(title(1), textEntry)).toBeNull();
      expect(screen.queryByRole("textbox", { name: "写日志" })).toBeNull();
      expect(screen.queryByRole("button", { name: "重新读取时间线" })).toBeNull();
      expect(posts).toEqual([]);
    },
  );
});
