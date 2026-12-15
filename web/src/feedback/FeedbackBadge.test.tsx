import { focusManager } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import { feedbackItem } from "../test/handlers/feedback";
import { apiError, formOf, http, server } from "../test/server";
import { countPendingFeedback } from "./api";
import { FeedbackChannel } from "./FeedbackChannel";

type User = ReturnType<typeof userEvent.setup>;

const item = feedbackItem("feedback:synthetic", { text: "测试反馈", createdBy: "member" });
const olderItem = feedbackItem("feedback:older", { text: "原有反馈" });
const listPath = "/api/v1/feedback";
const summaryPath = "/api/v1/feedback/summary";

// Every gate a test left closed opens as it ends, so that no read outlives it.
const gates: Array<() => void> = [];
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  gates.push(open);
  return { opened, open: () => act(async () => open()) };
}

// Same account transition as the desktop: an old channel is replaced with a
// new account's channel, not reused with old queries and drafts.
const signIn = (id: string) =>
  setSession({
    csrfToken: "synthetic-feedback-csrf",
    expiresAt: "2026-12-12T20:00:00Z",
    user: {
      id,
      username: id,
      role: "member",
      status: "active",
      createdAt: "2026-12-01T00:00:00Z",
      mustChangePassword: false,
    },
  });

// countReads answers the n-th read of the count with the n-th number, held
// back by the gate beside it, and says how many there were.
function countReads(...answers: Array<number | [number, ReturnType<typeof gate>]>) {
  let reads = 0;
  server.use(
    http.get(summaryPath, async ({ response }) => {
      const answer = answers[Math.min(reads++, answers.length - 1)];
      if (typeof answer === "number") return response(200).json({ pending: answer });
      await answer[1].opened;
      return response(200).json({ pending: answer[0] });
    }),
  );
  return () => reads;
}

const badgeName = (count: number) => (count === 0 ? "问题反馈" : `问题反馈，${count} 条待处理`);
const badge = (count: number) => screen.findByRole("button", { name: badgeName(count) });
const badgeNow = (count: number) => screen.queryByRole("button", { name: badgeName(count) });

async function openFrom(user: User, count: number) {
  await user.click(await badge(count));
  return screen.findByRole("dialog", { name: "问题反馈" });
}
const close = (user: User, panel: HTMLElement) =>
  user.click(within(panel).getByRole("button", { name: "关闭问题反馈" }));

async function submit(user: User, panel: HTMLElement, text: string) {
  const composer = within(panel).getByRole("form", { name: "新反馈" });
  await user.type(within(composer).getByLabelText("新反馈内容"), text);
  await user.keyboard("{Control>}{Enter}{/Control}");
}

afterEach(async () => {
  await act(async () => {
    for (const open of gates.splice(0)) open();
  });
  focusManager.setFocused(undefined);
  setSession();
  vi.useRealTimers();
});

describe("反馈桌面徽标", () => {
  it.each([{ pending: -1 }, { pending: "9" }, { pending: 9, extra: true }])(
    "rejects malformed summaries: %j",
    async (body) => {
      signIn("test-reader");
      server.use(http.get(summaryPath, ({ response }) => response.untyped(HttpResponse.json(body))));
      await expect(countPendingFeedback()).rejects.toMatchObject({ status: 200, code: "malformed_response" });
    },
  );

  it("uses only the summary when closed and only the list when open, even in a background tab", async () => {
    signIn("test-reader");
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    focusManager.setFocused(false);
    const counts = countReads(1);
    let lists = 0;
    server.use(
      http.get(listPath, ({ response }) => {
        lists++;
        return response(200).json({ items: [item] });
      }),
    );
    const user = userEvent.setup();
    render(<FeedbackChannel />);
    await badge(1);
    expect([counts(), lists]).toEqual([1, 0]);
    await act(() => vi.advanceTimersByTimeAsync(59_999));
    expect([counts(), lists]).toEqual([1, 0]);
    await act(() => vi.advanceTimersByTimeAsync(1));
    await waitFor(() => expect([counts(), lists]).toEqual([2, 0]));

    const panel = await openFrom(user, 1);
    await within(panel).findByText(item.text);
    expect([counts(), lists]).toEqual([2, 1]);
    await act(() => vi.advanceTimersByTimeAsync(14_999));
    expect([counts(), lists]).toEqual([2, 1]);
    await act(() => vi.advanceTimersByTimeAsync(1));
    await waitFor(() => expect([counts(), lists]).toEqual([2, 2]));

    await close(user, panel);
    await waitFor(() => expect([counts(), lists]).toEqual([3, 2]));
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect([counts(), lists]).toEqual([3, 2]);
  });

  it("does not replace a newer badge with an earlier list that finished last", async () => {
    signIn("test-reader");
    countReads(2, 3);
    const stale = gate();
    let asked = false;
    server.use(
      http.get(listPath, async ({ response }) => {
        asked = true;
        await stale.opened;
        return response(200).json({ items: [item] });
      }),
    );
    const user = userEvent.setup();
    render(<FeedbackChannel />);
    const panel = await openFrom(user, 2);
    await waitFor(() => expect(asked).toBe(true));
    await close(user, panel);
    await badge(3);
    await stale.open();
    await act(async () => {
      await new Promise((done) => setTimeout(done, 30));
    });
    expect(badgeNow(3)).toBeVisible();
  });

  it("keeps an editor while a poll moves its item out of the current filter", async () => {
    signIn("test-reader");
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    countReads(1);
    let resolved = false;
    server.use(http.get(listPath, ({ response }) => response(200).json({ items: [{ ...item, resolved }] })));
    const user = userEvent.setup();
    render(<FeedbackChannel />);
    const panel = await openFrom(user, 1);
    await user.click(await within(panel).findByRole("button", { name: "编辑反馈" }));
    const field = within(panel).getByLabelText("编辑反馈内容");
    await user.type(field, "还在写");
    resolved = true;
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    await within(panel).findByRole("tab", { name: "已处理 1" });
    expect(field).toBeInTheDocument();
    expect(field).toHaveValue(item.text + "还在写");
  });

  it("ignores an older summary after a close/open/close transition", async () => {
    signIn("test-reader");
    const stale = gate();
    const counts = countReads([9, stale], 1);
    server.use(http.get(listPath, ({ response }) => response(200).json({ items: [item] })));
    const user = userEvent.setup();
    render(<FeedbackChannel />);
    await waitFor(() => expect(counts()).toBe(1));
    const panel = await openFrom(user, 0);
    await within(panel).findByText(item.text);
    await close(user, panel);
    await waitFor(() => expect(counts()).toBe(2));
    await stale.open();
    expect(await badge(1)).toBeTruthy();
    expect(badgeNow(9)).toBeNull();
  });

  it("shows what the panel showed when it closes, until the count is read again", async () => {
    signIn("test-reader");
    const fresh = gate();
    const counts = countReads(5, [4, fresh]);
    server.use(
      http.get(listPath, ({ response }) => response(200).json({ items: [item, olderItem] })),
      http.patch("/api/v1/feedback/{feedbackId}", ({ response }) => response(200).json({ ...item, resolved: true })),
    );
    const user = userEvent.setup();
    render(<FeedbackChannel />);
    const panel = await openFrom(user, 5);
    const row = (await within(panel).findByText(item.text)).closest("li")!;
    await user.click(within(row).getByRole("checkbox", { name: "标记为已处理" }));
    await within(panel).findByRole("tab", { name: "待处理 1" });
    await close(user, panel);
    await waitFor(() => expect(counts()).toBe(2));
    expect(badgeNow(1)).toBeVisible();
    await fresh.open();
    await badge(4);
  });

  it("replaces a stale closed count when a resolve receipt arrives after closing", async () => {
    signIn("test-reader");
    const write = gate();
    const stale = gate();
    const counts = countReads(1, [1, stale], 0);
    let writes = 0;
    server.use(
      http.get(listPath, ({ response }) => response(200).json({ items: [item] })),
      http.patch("/api/v1/feedback/{feedbackId}", async ({ response }) => {
        writes++;
        await write.opened;
        return response(200).json({ ...item, resolved: true });
      }),
    );
    const user = userEvent.setup();
    render(<FeedbackChannel />);
    const panel = await openFrom(user, 1);
    await user.click(await within(panel).findByRole("checkbox", { name: "标记为已处理" }));
    await waitFor(() => expect(writes).toBe(1));
    await close(user, panel);
    await waitFor(() => expect(counts()).toBe(2));
    await write.open();
    await waitFor(() => expect(counts()).toBe(3));
    await badge(0);
    await stale.open();
    expect(badgeNow(1)).toBeNull();
    expect(writes).toBe(1);
  });

  // The list was read before the last count, which knows of items the list
  // does not: what is left of the list does not stand in for it.
  it.each(["resolve", "delete"] as const)(
    "keeps the last count when a %s receipt changes an older list",
    async (action) => {
      signIn("test-reader");
      const reopeningList = gate();
      const staleCount = gate();
      const freshCount = gate();
      const write = gate();
      const counts = countReads(1, 3, [3, staleCount], [2, freshCount]);
      // Someone reopened the item after this list was read.
      const listed = action === "delete" ? [{ ...item, resolved: true }, olderItem] : [item];
      let lists = 0;
      let writes = 0;
      server.use(
        http.get(listPath, async ({ response }) => {
          if (++lists > 1) await reopeningList.opened;
          return response(200).json({ items: listed });
        }),
        http.patch("/api/v1/feedback/{feedbackId}", async ({ response }) => {
          writes++;
          await write.opened;
          return response(200).json({ ...item, resolved: true });
        }),
        http.delete("/api/v1/feedback/{feedbackId}", async ({ response }) => {
          writes++;
          await write.opened;
          return response(204).empty();
        }),
      );
      const user = userEvent.setup();
      render(<FeedbackChannel />);
      const panel = await openFrom(user, 1);
      if (action === "delete") await user.click(await within(panel).findByRole("tab", { name: "已处理 1" }));
      await within(panel).findByText(item.text);
      await close(user, panel);

      const reopened = await openFrom(user, 3);
      await waitFor(() => expect(lists).toBe(2));
      if (action === "delete") {
        await user.click(await within(reopened).findByRole("button", { name: "删除反馈" }));
        await user.click(within(reopened).getByRole("button", { name: /^删除$/ }));
      } else {
        await user.click(await within(reopened).findByRole("checkbox", { name: "标记为已处理" }));
      }
      await waitFor(() => expect(writes).toBe(1));
      await close(user, reopened);
      await waitFor(() => expect(counts()).toBe(3));

      await write.open();
      await waitFor(() => expect(counts()).toBe(4));
      expect(badgeNow(3)).toBeVisible();

      await freshCount.open();
      await badge(2);
      await staleCount.open();
      expect(badgeNow(2)).toBeVisible();
      expect([counts(), lists, writes]).toEqual([4, 2, 1]);
    },
  );

  it("does not show the previous account's held read after the desktop is replaced", async () => {
    const old = gate();
    const counts = countReads([9, old], 1);
    signIn("test-first");
    const view = render(<FeedbackChannel key="test-first" />);
    await waitFor(() => expect(counts()).toBe(1));
    setSession();
    view.rerender(<></>);
    signIn("test-next");
    view.rerender(<FeedbackChannel key="test-next" />);
    await badge(1);
    await old.open();
    expect(badgeNow(9)).toBeNull();
    expect(counts()).toBe(2);
  });
});

describe("清单与写入", () => {
  it("does not take the written item for the whole list when the panel closes before the first read", async () => {
    signIn("test-reader");
    const list = gate();
    const fresh = gate();
    const counts = countReads(12, [13, fresh]);
    let lists = 0;
    server.use(
      http.get(listPath, async ({ response }) => {
        lists++;
        await list.opened;
        return response(200).json({ items: [] });
      }),
      http.post(listPath, ({ response }) => response(201).json(item)),
    );
    const user = userEvent.setup();
    render(<FeedbackChannel />);
    const panel = await openFrom(user, 12);
    await submit(user, panel, item.text);
    await waitFor(() => expect(lists).toBe(2));
    expect(within(panel).getByText("正在读取反馈…")).toBeVisible();
    // Nor does it say 0 beside a badge that said 12.
    expect(within(panel).getByRole("tab", { name: "待处理" })).toBeVisible();
    await close(user, panel);
    await waitFor(() => expect(counts()).toBe(2));
    expect(badgeNow(12)).toBeVisible();
    await fresh.open();
    await badge(13);
    expect([counts(), lists]).toEqual([2, 2]);
  });

  it("lists everyone's feedback when one is submitted before the first read arrives", async () => {
    signIn("test-reader");
    countReads(1);
    const old = gate();
    const signals: AbortSignal[] = [];
    server.use(
      http.get(listPath, async ({ request, response }) => {
        if (signals.push(request.signal) > 1) return response(200).json({ items: [item, olderItem] });
        await old.opened;
        return response(200).json({ items: [olderItem] });
      }),
      http.post(listPath, ({ response }) => response(201).json(item)),
    );
    const user = userEvent.setup();
    render(<FeedbackChannel />);
    const panel = await openFrom(user, 1);
    await waitFor(() => expect(signals).toHaveLength(1));
    await submit(user, panel, item.text);
    await within(panel).findByText(item.text);
    expect(within(panel).getByText(olderItem.text)).toBeVisible();
    expect(signals.map((signal) => signal.aborted)).toEqual([true, false]);
    await old.open();
    expect(within(panel).getByText(item.text)).toBeVisible();
  });

  it("reads the list again when feedback is submitted after the first read failed", async () => {
    signIn("test-reader");
    countReads(1);
    let failing = true;
    let lists = 0;
    server.use(
      http.get(listPath, ({ response }) => {
        lists++;
        if (failing) return response(503).json(apiError("feedback_unavailable"));
        return response(200).json({ items: [item, olderItem] });
      }),
      http.post(listPath, ({ response }) => response(201).json(item)),
    );
    const user = userEvent.setup();
    render(<FeedbackChannel />);
    const panel = await openFrom(user, 1);
    await within(panel).findByRole("button", { name: "重试" });

    await submit(user, panel, item.text);
    await waitFor(() => expect(lists).toBe(2));
    await within(panel).findByRole("button", { name: "重试" });
    expect(within(panel).queryByRole("list", { name: "反馈清单" })).toBeNull();

    failing = false;
    await submit(user, panel, item.text);
    await within(panel).findByText(olderItem.text);
    expect(within(panel).getByRole("tab", { name: "待处理 2" })).toBeVisible();
  });

  it("drops a retry on its way when a submission is confirmed", async () => {
    signIn("test-reader");
    countReads(1);
    const retry = gate();
    const signals: AbortSignal[] = [];
    server.use(
      http.get(listPath, async ({ request, response }) => {
        const read = signals.push(request.signal);
        if (read === 1) return response(503).json(apiError("feedback_unavailable"));
        if (read > 2) return response(200).json({ items: [item] });
        await retry.opened;
        return response(200).json({ items: [] });
      }),
      http.post(listPath, ({ response }) => response(201).json(item)),
    );
    const user = userEvent.setup();
    render(<FeedbackChannel />);
    const panel = await openFrom(user, 1);
    await user.click(await within(panel).findByRole("button", { name: "重试" }));
    await waitFor(() => expect(signals).toHaveLength(2));
    await submit(user, panel, item.text);
    await within(panel).findByText(item.text);
    expect(signals[1].aborted).toBe(true);
    await retry.open();
    expect(within(panel).getByText(item.text)).toBeVisible();
  });

  it("keeps an edit's draft when a confirmed write drops its conflict check", async () => {
    signIn("test-reader");
    countReads(1);
    const draftText = "需要保留的编辑草稿";
    const created = feedbackItem("feedback:second", { text: "另外一条已提交反馈" });
    const check = gate();
    const signals: AbortSignal[] = [];
    let edits = 0;
    server.use(
      http.get(listPath, async ({ request, response }) => {
        if (signals.push(request.signal) === 1) return response(200).json({ items: [item] });
        await check.opened;
        return response(200).json({ items: [{ ...item, version: item.version + 1 }] });
      }),
      http.put("/api/v1/feedback/{feedbackId}", ({ response }) => {
        edits++;
        return response(409).json(apiError("feedback_changed"));
      }),
      http.post(listPath, ({ response }) => response(201).json(created)),
    );
    const user = userEvent.setup();
    render(<FeedbackChannel />);
    const panel = await openFrom(user, 1);
    await user.click(await within(panel).findByRole("button", { name: "编辑反馈" }));
    const editor = within(panel).getByRole("form", { name: "编辑反馈" });
    const field = within(editor).getByLabelText("编辑反馈内容");
    await user.clear(field);
    await user.type(field, draftText);
    await user.click(within(editor).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(signals).toHaveLength(2));

    await submit(user, panel, created.text);
    await within(panel).findByText(created.text);
    expect(signals[1].aborted).toBe(true);
    await check.open();
    await within(editor).findByRole("button", { name: "核对最新版本" });
    expect(field).toHaveValue(draftText);
    expect(within(panel).getByText(created.text)).toBeVisible();
    expect(edits).toBe(1);
  });

  it("replaces a pre-conflict poll but keeps the version check across closing and reopening", async () => {
    signIn("test-reader");
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    countReads(1);
    const poll = gate();
    const check = gate();
    const latest = { ...item, text: "服务器确认的新版本", version: item.version + 1 };
    const saved = { ...latest, text: "我手动保存的内容", version: latest.version + 1 };
    const signals: AbortSignal[] = [];
    const versions: FormDataEntryValue[] = [];
    server.use(
      http.get(listPath, async ({ request, response }) => {
        switch (signals.push(request.signal)) {
          case 1:
            return response(200).json({ items: [item] });
          case 2:
            await poll.opened;
            return response(200).json({ items: [] });
          default:
            await check.opened;
            return response(200).json({ items: [latest] });
        }
      }),
      http.put("/api/v1/feedback/{feedbackId}", ({ request, response }) => {
        versions.push(formOf(request).get("version") ?? "");
        if (versions.length === 1) return response(409).json(apiError("feedback_changed"));
        return response(200).json(saved);
      }),
    );
    const user = userEvent.setup();
    render(<FeedbackChannel />);
    const panel = await openFrom(user, 1);
    await within(panel).findByText(item.text);
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    await waitFor(() => expect(signals).toHaveLength(2));
    await user.click(await within(panel).findByRole("button", { name: "编辑反馈" }));
    await user.click(within(panel).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(signals).toHaveLength(3));
    expect(signals.map((signal) => signal.aborted)).toEqual([false, true, false]);

    await close(user, panel);
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(signals).toHaveLength(3);
    expect(signals[2].aborted).toBe(false);

    const reopened = await openFrom(user, 1);
    await poll.open();
    await check.open();
    await within(reopened).findByText(latest.text);
    expect(signals).toHaveLength(3);
    expect(versions).toEqual([String(item.version)]);

    await user.click(within(reopened).getByRole("button", { name: "编辑反馈" }));
    const editor = within(reopened).getByRole("form", { name: "编辑反馈" });
    const field = within(editor).getByLabelText("编辑反馈内容");
    await user.clear(field);
    await user.type(field, saved.text);
    await user.click(within(editor).getByRole("button", { name: "保存" }));
    await within(reopened).findByText(saved.text);
    expect(versions).toEqual([String(item.version), String(latest.version)]);
  });
});
