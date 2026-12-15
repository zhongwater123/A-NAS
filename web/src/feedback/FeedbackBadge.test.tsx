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

const item = feedbackItem("feedback:synthetic", { text: "测试反馈", createdBy: "member" });
const listPath = "/api/v1/feedback";
const summaryPath = "/api/v1/feedback/summary";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

// Same account transition as the desktop: an old channel is replaced with a
// new account's channel, not reused with old queries and drafts.
const signedIn = (id: string) =>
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

const badge = (count: number) =>
  screen.findByRole("button", {
    name: count === 0 ? "问题反馈" : `问题反馈，${count} 条待处理`,
  });

afterEach(() => {
  focusManager.setFocused(undefined);
  setSession();
  vi.useRealTimers();
});

describe("反馈桌面徽标", () => {
  it.each([{ pending: -1 }, { pending: "9" }, { pending: 9, extra: true }])(
    "rejects malformed summaries: %j",
    async (body) => {
      signedIn("test-reader");
      server.use(http.get(summaryPath, ({ response }) => response.untyped(HttpResponse.json(body))));
      await expect(countPendingFeedback()).rejects.toMatchObject({ status: 200, code: "malformed_response" });
    },
  );

  it("uses only the summary when closed and only the list when open, even in a background tab", async () => {
    signedIn("test-reader");
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    focusManager.setFocused(false);
    let summaryReads = 0;
    let fullReads = 0;
    server.use(
      http.get(summaryPath, ({ response }) => {
        summaryReads++;
        return response(200).json({ pending: 1 });
      }),
      http.get(listPath, ({ response }) => {
        fullReads++;
        return response(200).json({ items: [item] });
      }),
    );
    const user = userEvent.setup();
    const view = render(<FeedbackChannel />);
    await badge(1);
    expect([summaryReads, fullReads]).toEqual([1, 0]);
    await act(() => vi.advanceTimersByTimeAsync(59_999));
    expect([summaryReads, fullReads]).toEqual([1, 0]);
    await act(() => vi.advanceTimersByTimeAsync(1));
    await waitFor(() => expect([summaryReads, fullReads]).toEqual([2, 0]));

    await user.click(await badge(1));
    const panel = await screen.findByRole("dialog", { name: "问题反馈" });
    await within(panel).findByText(item.text);
    expect([summaryReads, fullReads]).toEqual([2, 1]);
    await act(() => vi.advanceTimersByTimeAsync(14_999));
    expect([summaryReads, fullReads]).toEqual([2, 1]);
    await act(() => vi.advanceTimersByTimeAsync(1));
    await waitFor(() => expect([summaryReads, fullReads]).toEqual([2, 2]));

    await user.click(within(panel).getByRole("button", { name: "关闭问题反馈" }));
    await waitFor(() => expect([summaryReads, fullReads]).toEqual([3, 2]));
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect([summaryReads, fullReads]).toEqual([3, 2]);
    view.unmount();
  });

  it("ignores an older summary after a close/open/close transition", async () => {
    signedIn("test-reader");
    const stale = deferred();
    let summaryReads = 0;
    server.use(
      http.get(summaryPath, async ({ response }) => {
        if (++summaryReads === 1) {
          await stale.promise;
          return response(200).json({ pending: 9 });
        }
        return response(200).json({ pending: 1 });
      }),
      http.get(listPath, ({ response }) => response(200).json({ items: [item] })),
    );
    const user = userEvent.setup();
    render(<FeedbackChannel />);
    await waitFor(() => expect(summaryReads).toBe(1));
    await user.click(await badge(0));
    const panel = await screen.findByRole("dialog", { name: "问题反馈" });
    await within(panel).findByText(item.text);
    await user.click(within(panel).getByRole("button", { name: "关闭问题反馈" }));
    await waitFor(() => expect(summaryReads).toBe(2));
    await act(async () => stale.resolve());
    expect(await badge(1)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "问题反馈，9 条待处理" })).toBeNull();
  });

  it("replaces a stale closed count when a resolve receipt arrives after closing", async () => {
    signedIn("test-reader");
    const write = deferred();
    const stale = deferred();
    let writes = 0;
    let pending = 1;
    let summaryReads = 0;
    server.use(
      http.get(summaryPath, async ({ response }) => {
        if (++summaryReads === 2) {
          await stale.promise;
          return response(200).json({ pending: 1 });
        }
        return response(200).json({ pending });
      }),
      http.get(listPath, ({ response }) => response(200).json({ items: [item] })),
      http.patch("/api/v1/feedback/{feedbackId}", async ({ response }) => {
        writes++;
        await write.promise;
        pending = 0;
        return response(200).json({ ...item, resolved: true });
      }),
    );
    const user = userEvent.setup();
    render(<FeedbackChannel />);
    await user.click(await badge(1));
    const panel = await screen.findByRole("dialog", { name: "问题反馈" });
    await user.click(await within(panel).findByRole("checkbox", { name: "标记为已处理" }));
    await waitFor(() => expect(writes).toBe(1));
    await user.click(within(panel).getByRole("button", { name: "关闭问题反馈" }));
    await waitFor(() => expect(summaryReads).toBe(2));
    await act(async () => write.resolve());
    await waitFor(() => expect(summaryReads).toBe(3));
    await badge(0);
    await act(async () => stale.resolve());
    expect(screen.queryByRole("button", { name: "问题反馈，1 条待处理" })).toBeNull();
    expect(writes).toBe(1);
  });

  it("does not replace the confirmed count with a partial list after creating feedback", async () => {
    signedIn("test-reader");
    const list = deferred();
    const fresh = deferred();
    let summaries = 0;
    let lists = 0;
    let posts = 0;
    server.use(
      http.get(summaryPath, async ({ response }) => {
        if (++summaries === 1) return response(200).json({ pending: 12 });
        await fresh.promise;
        return response(200).json({ pending: 13 });
      }),
      http.get(listPath, async ({ response }) => {
        lists++;
        await list.promise;
        return response(200).json({ items: [] });
      }),
      http.post(listPath, ({ response }) => {
        posts++;
        return response(201).json(item);
      }),
    );
    const user = userEvent.setup();
    render(<FeedbackChannel />);
    await user.click(await badge(12));
    const panel = await screen.findByRole("dialog", { name: "问题反馈" });
    const composer = within(panel).getByRole("form", { name: "新反馈" });
    try {
      await user.type(within(composer).getByLabelText("新反馈内容"), item.text);
      await user.keyboard("{Control>}{Enter}{/Control}");
      await waitFor(() => expect(lists).toBe(2));
      expect(within(panel).getByText("正在读取反馈…")).toBeVisible();
      await user.click(within(panel).getByRole("button", { name: "关闭问题反馈" }));
      await waitFor(() => expect(summaries).toBe(2));
      expect(screen.getByRole("button", { name: "问题反馈，12 条待处理" })).toBeTruthy();
      expect(screen.queryByRole("button", { name: "问题反馈，1 条待处理" })).toBeNull();
      await act(async () => fresh.resolve());
      await badge(13);
      expect([summaries, lists, posts]).toEqual([2, 2, 1]);
    } finally {
      await act(async () => {
        list.resolve();
        fresh.resolve();
      });
    }
  });

  it("does not show the previous account's held read after the desktop is replaced", async () => {
    const old = deferred();
    let summaryReads = 0;
    server.use(
      http.get(summaryPath, async ({ response }) => {
        if (++summaryReads === 1) {
          await old.promise;
          return response(200).json({ pending: 9 });
        }
        return response(200).json({ pending: 1 });
      }),
    );
    signedIn("test-first");
    const view = render(<FeedbackChannel key="test-first" />);
    await waitFor(() => expect(summaryReads).toBe(1));
    setSession();
    view.rerender(<></>);
    signedIn("test-next");
    view.rerender(<FeedbackChannel key="test-next" />);
    await badge(1);
    await act(async () => old.resolve());
    expect(screen.queryByRole("button", { name: "问题反馈，9 条待处理" })).toBeNull();
    expect(summaryReads).toBe(2);
  });
});

// Append to exact FeedbackBadge.test.tsx; standalone helpers are defined above.
it("keeps the latest verified summary after a receipt from a previously opened list", async () => {
  signedIn("test-reader");
  const reopeningList = deferred();
  const staleSummary = deferred();
  const freshSummary = deferred();
  const write = deferred();
  let summaries = 0;
  let lists = 0;
  let writes = 0;
  server.use(
    http.get(summaryPath, async ({ response }) => {
      switch (++summaries) {
        case 1:
          return response(200).json({ pending: 1 });
        case 2:
          return response(200).json({ pending: 3 });
        case 3:
          await staleSummary.promise;
          return response(200).json({ pending: 3 });
        default:
          await freshSummary.promise;
          return response(200).json({ pending: 2 });
      }
    }),
    http.get(listPath, async ({ response }) => {
      if (++lists > 1) await reopeningList.promise;
      return response(200).json({ items: [item] });
    }),
    http.patch("/api/v1/feedback/{feedbackId}", async ({ response }) => {
      writes++;
      await write.promise;
      return response(200).json({ ...item, resolved: true });
    }),
  );
  const user = userEvent.setup();
  render(<FeedbackChannel />);
  try {
    await user.click(await badge(1));
    const panel = await screen.findByRole("dialog", { name: "问题反馈" });
    await within(panel).findByText(item.text);
    await user.click(within(panel).getByRole("button", { name: "关闭问题反馈" }));
    await user.click(await badge(3));

    const reopened = await screen.findByRole("dialog", { name: "问题反馈" });
    await waitFor(() => expect(lists).toBe(2));
    await user.click(await within(reopened).findByRole("checkbox", { name: "标记为已处理" }));
    await waitFor(() => expect(writes).toBe(1));
    await user.click(within(reopened).getByRole("button", { name: "关闭问题反馈" }));
    await waitFor(() => expect(summaries).toBe(3));

    await act(async () => write.resolve());
    await waitFor(() => expect(summaries).toBe(4));
    expect(screen.getByRole("button", { name: "问题反馈，3 条待处理" })).toBeVisible();

    await act(async () => freshSummary.resolve());
    await badge(2);
    await act(async () => staleSummary.resolve());
    expect(screen.getByRole("button", { name: "问题反馈，2 条待处理" })).toBeVisible();
    expect([summaries, lists, writes]).toEqual([4, 2, 1]);
  } finally {
    await act(async () => {
      write.resolve();
      reopeningList.resolve();
      staleSummary.resolve();
      freshSummary.resolve();
    });
  }
});

// Append to exact FeedbackBadge.test.tsx; standalone helpers are defined above.
it("lists everyone's feedback when one is submitted before the first full read arrives", async () => {
  signedIn("test-reader");
  const oldList = deferred();
  const oldTransportFinished = deferred();
  const olderItem = feedbackItem("feedback:pre-create-fixture", { text: "原有反馈占位" });
  let lists = 0;
  let posts = 0;
  const watchOldResponse = ({ request, response }: { request: Request; response: Response }) => {
    if (new URL(request.url).pathname === listPath && response.headers.get("x-fixture-read") === "pre-create") {
      oldTransportFinished.resolve();
    }
  };
  server.events.on("response:mocked", watchOldResponse);
  server.use(
    http.get(summaryPath, ({ response }) => response(200).json({ pending: 1 })),
    http.get(listPath, async ({ request, response }) => {
      if (++lists === 1) {
        request.signal.addEventListener("abort", () => oldTransportFinished.resolve(), { once: true });
        await oldList.promise;
        return response(200).json({ items: [olderItem] }, { headers: { "x-fixture-read": "pre-create" } });
      }
      return response(200).json({ items: [item, olderItem] });
    }),
    http.post(listPath, ({ response }) => {
      posts++;
      return response(201).json(item);
    }),
  );
  const user = userEvent.setup();
  render(<FeedbackChannel />);
  try {
    await user.click(await badge(1));
    const panel = await screen.findByRole("dialog", { name: "问题反馈" });
    await waitFor(() => expect(lists).toBe(1));
    const composer = within(panel).getByRole("form", { name: "新反馈" });
    await user.type(within(composer).getByLabelText("新反馈内容"), item.text);
    await user.keyboard("{Control>}{Enter}{/Control}");
    await within(panel).findByText(item.text);
    expect(within(panel).getByText(olderItem.text)).toBeVisible();
    expect([lists, posts]).toEqual([2, 1]);

    await act(async () => {
      oldList.resolve();
      await oldTransportFinished.promise;
      await new Promise<void>((done) => setTimeout(done, 0));
    });
    expect(within(panel).getByText(item.text)).toBeVisible();
    expect([lists, posts]).toEqual([2, 1]);
  } finally {
    await act(async () => oldList.resolve());
    server.events.removeListener("response:mocked", watchOldResponse);
  }
});

// Append to exact FeedbackBadge.test.tsx; existing helpers are available above.
it("keeps a confirmed creation when a held manual list retry later returns old data", async () => {
  signedIn("test-reader");
  const staleRetry = deferred();
  const retryTransportFinished = deferred();
  let lists = 0;
  let posts = 0;
  const watchRetry = ({ request, response }: { request: Request; response: Response }) => {
    if (new URL(request.url).pathname === listPath && response.headers.get("x-fixture-read") === "manual-pre-create") {
      retryTransportFinished.resolve();
    }
  };
  server.events.on("response:mocked", watchRetry);
  server.use(
    http.get(summaryPath, ({ response }) => response(200).json({ pending: 1 })),
    http.get(listPath, async ({ request, response }) => {
      if (++lists === 1) {
        return response(503).json({ error: { code: "feedback_unavailable", message: "测试读取失败" } });
      }
      if (lists === 2) {
        request.signal.addEventListener("abort", () => retryTransportFinished.resolve(), { once: true });
        await staleRetry.promise;
        return response(200).json({ items: [] }, { headers: { "x-fixture-read": "manual-pre-create" } });
      }
      return response(200).json({ items: [item] });
    }),
    http.post(listPath, ({ response }) => {
      posts++;
      return response(201).json(item);
    }),
  );
  const user = userEvent.setup();
  render(<FeedbackChannel />);
  try {
    await user.click(await badge(1));
    const panel = await screen.findByRole("dialog", { name: "问题反馈" });
    await user.click(await within(panel).findByRole("button", { name: "重试" }));
    await waitFor(() => expect(lists).toBe(2));
    const composer = within(panel).getByRole("form", { name: "新反馈" });
    await user.type(within(composer).getByLabelText("新反馈内容"), item.text);
    await user.keyboard("{Control>}{Enter}{/Control}");
    await within(panel).findByText(item.text);

    await act(async () => {
      staleRetry.resolve();
      await retryTransportFinished.promise;
      await new Promise<void>((done) => setTimeout(done, 0));
    });
    expect(within(panel).getByText(item.text)).toBeVisible();
    expect(posts).toBe(1);
  } finally {
    await act(async () => staleRetry.resolve());
    server.events.removeListener("response:mocked", watchRetry);
  }
});

it("refreshes the summary after deleting an item a stale list marked as resolved", async () => {
  signedIn("test-reader");
  const olderResolved = { ...item, resolved: true };
  const anotherOpen = feedbackItem("feedback:another-open", { text: "另一条反馈" });
  const reopeningList = deferred();
  const staleSummary = deferred();
  const freshSummary = deferred();
  const write = deferred();
  let summaries = 0;
  let lists = 0;
  let writes = 0;
  server.use(
    http.get(summaryPath, async ({ response }) => {
      switch (++summaries) {
        case 1:
          return response(200).json({ pending: 1 });
        case 2:
          return response(200).json({ pending: 3 });
        case 3:
          await staleSummary.promise;
          return response(200).json({ pending: 3 });
        default:
          await freshSummary.promise;
          return response(200).json({ pending: 2 });
      }
    }),
    http.get(listPath, async ({ response }) => {
      if (++lists > 1) await reopeningList.promise;
      return response(200).json({ items: [olderResolved, anotherOpen] });
    }),
    http.delete("/api/v1/feedback/{feedbackId}", async ({ response }) => {
      writes++;
      await write.promise;
      return response(204).empty();
    }),
  );
  const user = userEvent.setup();
  render(<FeedbackChannel />);
  try {
    await user.click(await badge(1));
    const panel = await screen.findByRole("dialog", { name: "问题反馈" });
    await user.click(await within(panel).findByRole("tab", { name: "已处理 1" }));
    await within(panel).findByText(item.text);
    await user.click(within(panel).getByRole("button", { name: "关闭问题反馈" }));
    await user.click(await badge(3));

    const reopened = await screen.findByRole("dialog", { name: "问题反馈" });
    await waitFor(() => expect(lists).toBe(2));
    await user.click(await within(reopened).findByRole("button", { name: "删除反馈" }));
    await user.click(within(reopened).getByRole("button", { name: /^删除$/ }));
    await waitFor(() => expect(writes).toBe(1));
    await user.click(within(reopened).getByRole("button", { name: "关闭问题反馈" }));
    await waitFor(() => expect(summaries).toBe(3));

    await act(async () => write.resolve());
    await waitFor(() => expect(summaries).toBe(4));
    expect(screen.getByRole("button", { name: "问题反馈，3 条待处理" })).toBeVisible();

    await act(async () => freshSummary.resolve());
    await badge(2);
    await act(async () => staleSummary.resolve());
    expect(screen.getByRole("button", { name: "问题反馈，2 条待处理" })).toBeVisible();
    expect([summaries, lists, writes]).toEqual([4, 2, 1]);
  } finally {
    await act(async () => {
      write.resolve();
      reopeningList.resolve();
      staleSummary.resolve();
      freshSummary.resolve();
    });
  }
});

it("keeps an edit draft when an otherwise valid conflict read was superseded by a separate receipt", async () => {
  signedIn("test-reader");
  const draftText = "需要保留的编辑草稿";
  const created = feedbackItem("feedback:second", { text: "另外一条已提交反馈" });
  const stale = deferred();
  const delivered = deferred();
  let reads = 0;
  let edits = 0;
  let creates = 0;
  const watch = ({ response }: { response: Response }) => {
    if (response.headers.get("x-fixture-read") === "held-conflict") delivered.resolve();
  };
  server.events.on("response:mocked", watch);
  server.use(
    http.get(summaryPath, ({ response }) => response(200).json({ pending: 1 })),
    http.get(listPath, async ({ request, response }) => {
      if (++reads === 1) return response(200).json({ items: [item] });
      if (reads === 2) {
        request.signal.addEventListener("abort", () => delivered.resolve(), { once: true });
        await stale.promise;
        return response(200).json(
          { items: [{ ...item, version: item.version + 1 }] },
          {
            headers: { "x-fixture-read": "held-conflict" },
          },
        );
      }
      return response(200).json({ items: [item, created] });
    }),
    http.put("/api/v1/feedback/{feedbackId}", ({ response }) => {
      edits++;
      return response(409).json(apiError("feedback_changed"));
    }),
    http.post(listPath, ({ response }) => {
      creates++;
      return response(201).json(created);
    }),
  );
  const user = userEvent.setup();
  render(<FeedbackChannel />);
  try {
    await user.click(await badge(1));
    const panel = await screen.findByRole("dialog", { name: "问题反馈" });
    await user.click(await within(panel).findByRole("button", { name: "编辑反馈" }));
    const editor = within(panel).getByRole("form", { name: "编辑反馈" });
    const input = within(editor).getByLabelText("编辑反馈内容");
    await user.clear(input);
    await user.type(input, draftText);
    await user.click(within(editor).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(reads).toBe(2));

    const composer = within(panel).getByRole("form", { name: "新反馈" });
    await user.type(within(composer).getByLabelText("新反馈内容"), created.text);
    await user.keyboard("{Control>}{Enter}{/Control}");
    await within(panel).findByText(created.text);
    await act(async () => {
      stale.resolve();
      await delivered.promise;
      await new Promise<void>((done) => setTimeout(done, 0));
    });
    const remaining = within(panel).getByRole("form", { name: "编辑反馈" });
    expect(within(remaining).getByLabelText("编辑反馈内容")).toHaveValue(draftText);
    expect(within(panel).getByText(created.text)).toBeVisible();
    expect([edits, creates]).toEqual([1, 1]);
  } finally {
    await act(async () => stale.resolve());
    server.events.removeListener("response:mocked", watch);
  }
});

it("replaces a pre-conflict poll but keeps the explicit version check across closing and reopening", async () => {
  signedIn("test-reader");
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const oldPoll = deferred();
  const explicit = deferred();
  const latest = { ...item, text: "服务器确认的新版本", version: item.version + 1 };
  const signals: AbortSignal[] = [];
  const versions: FormDataEntryValue[] = [];
  server.use(
    http.get(summaryPath, ({ response }) => response(200).json({ pending: 1 })),
    http.get(listPath, async ({ request, response }) => {
      switch (signals.push(request.signal)) {
        case 1:
          return response(200).json({ items: [item] });
        case 2:
          await oldPoll.promise;
          return response(200).json({ items: [] });
        case 3:
          await explicit.promise;
          return response(200).json({ items: [latest] });
        default:
          return response(200).json({ items: [latest] });
      }
    }),
    http.put("/api/v1/feedback/{feedbackId}", ({ request, response }) => {
      versions.push(formOf(request).get("version") ?? "");
      if (versions.length === 1) return response(409).json(apiError("feedback_changed"));
      return response(200).json({ ...latest, text: "我手动保存的内容", version: latest.version + 1 });
    }),
  );
  const user = userEvent.setup();
  render(<FeedbackChannel />);
  try {
    await user.click(await badge(1));
    const panel = await screen.findByRole("dialog", { name: "问题反馈" });
    await within(panel).findByText(item.text);
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    await waitFor(() => expect(signals).toHaveLength(2));
    await user.click(await within(panel).findByRole("button", { name: "编辑反馈" }));
    await user.click(within(panel).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(signals).toHaveLength(3));
    expect(signals[1].aborted).toBe(true);
    expect(signals[2].aborted).toBe(false);

    await user.click(within(panel).getByRole("button", { name: "关闭问题反馈" }));
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(signals).toHaveLength(3);
    expect(signals[2].aborted).toBe(false);
    expect(versions).toEqual([String(item.version)]);

    await user.click(await badge(1));
    const reopened = await screen.findByRole("dialog", { name: "问题反馈" });
    await act(async () => {
      oldPoll.resolve();
      explicit.resolve();
    });
    await within(reopened).findByText(latest.text);
    expect(signals).toHaveLength(3);
    expect(versions).toEqual([String(item.version)]);

    await user.click(within(reopened).getByRole("button", { name: "编辑反馈" }));
    const editor = within(reopened).getByRole("form", { name: "编辑反馈" });
    const text = within(editor).getByLabelText("编辑反馈内容");
    await user.clear(text);
    await user.type(text, "我手动保存的内容");
    await user.click(within(editor).getByRole("button", { name: "保存" }));
    await within(reopened).findByText("我手动保存的内容");
    expect(versions).toEqual([String(item.version), String(latest.version)]);
  } finally {
    await act(async () => {
      oldPoll.resolve();
      explicit.resolve();
    });
  }
});

it("reads the list again when feedback is submitted after the first read failed", async () => {
  signedIn("test-reader");
  const olderItem = feedbackItem("feedback:older", { text: "原有反馈" });
  let answer: "failed" | "listed" = "failed";
  let reads = 0;
  server.use(
    http.get(summaryPath, ({ response }) => response(200).json({ pending: 1 })),
    http.get(listPath, ({ response }) => {
      reads++;
      if (answer === "failed") return response(503).json(apiError("feedback_unavailable"));
      return response(200).json({ items: [item, olderItem] });
    }),
    http.post(listPath, ({ response }) => response(201).json(item)),
  );
  const user = userEvent.setup();
  render(<FeedbackChannel />);
  await user.click(await badge(1));
  const panel = await screen.findByRole("dialog", { name: "问题反馈" });
  const submit = async () => {
    const composer = within(panel).getByRole("form", { name: "新反馈" });
    await user.type(within(composer).getByLabelText("新反馈内容"), item.text);
    await user.keyboard("{Control>}{Enter}{/Control}");
  };
  await within(panel).findByRole("button", { name: "重试" });

  // The written item alone would look like the whole list.
  await submit();
  await waitFor(() => expect(reads).toBe(2));
  await within(panel).findByRole("button", { name: "重试" });
  expect(within(panel).queryByRole("list", { name: "反馈清单" })).toBeNull();

  answer = "listed";
  await submit();
  await within(panel).findByText(olderItem.text);
  expect(within(panel).getByRole("tab", { name: "待处理 2" })).toBeVisible();
});

it("shows what the panel showed when it closes, until the count is read again", async () => {
  signedIn("test-reader");
  const other = feedbackItem("feedback:other", { text: "另一条反馈" });
  const fresh = deferred();
  let summaries = 0;
  server.use(
    http.get(summaryPath, async ({ response }) => {
      if (++summaries === 1) return response(200).json({ pending: 5 });
      await fresh.promise;
      return response(200).json({ pending: 4 });
    }),
    http.get(listPath, ({ response }) => response(200).json({ items: [item, other] })),
    http.patch("/api/v1/feedback/{feedbackId}", ({ response }) => response(200).json({ ...item, resolved: true })),
  );
  const user = userEvent.setup();
  render(<FeedbackChannel />);
  try {
    await user.click(await badge(5));
    const panel = await screen.findByRole("dialog", { name: "问题反馈" });
    const row = (await within(panel).findByText(item.text)).closest("li")!;
    await user.click(within(row).getByRole("checkbox", { name: "标记为已处理" }));
    await within(panel).findByRole("tab", { name: "待处理 1" });
    await user.click(within(panel).getByRole("button", { name: "关闭问题反馈" }));
    await waitFor(() => expect(summaries).toBe(2));
    expect(screen.getByRole("button", { name: "问题反馈，1 条待处理" })).toBeVisible();

    await act(async () => fresh.resolve());
    await badge(4);
  } finally {
    await act(async () => fresh.resolve());
  }
});
