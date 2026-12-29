import { focusManager } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { deferred } from "../test/deferred";
import { feedbackItem } from "../test/handlers/feedback";
import { http } from "../test/server";
import { FeedbackChannel } from "./FeedbackChannel";
import { cardOf, openPanel, press, reads, refuse, serve, setupFeedback, showPanel } from "./testFeedback";

const item = feedbackItem("feedback:synthetic", { text: "测试反馈", createdBy: "member" });
const olderItem = feedbackItem("feedback:older", { text: "原有反馈" });
const listPath = "/api/v1/feedback";
const summaryPath = "/api/v1/feedback/summary";

setupFeedback();
afterEach(() => {
  focusManager.setFocused(undefined);
  vi.useRealTimers();
});

const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const badge = (count: number) => screen.findByRole("button", { name: `问题反馈，${count} 条待处理` });
const readsOf = (path: string) => reads.filter((read) => read === path).length;

describe("反馈桌面徽标", () => {
  it("reads only the count while closed and only the list while open, even in a background tab", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    focusManager.setFocused(false);
    serve([item]);
    render(<FeedbackChannel />);
    const counted = () => [readsOf(summaryPath), readsOf(listPath)];
    await badge(1);
    await pass(59_999);
    expect(counted()).toEqual([1, 0]);
    await pass(1);
    await waitFor(() => expect(counted()).toEqual([2, 0]));

    const panel = await openPanel();
    await cardOf(item.text);
    await pass(14_999);
    expect(counted()).toEqual([2, 1]);
    await pass(1);
    await waitFor(() => expect(counted()).toEqual([2, 2]));

    await press(panel, "关闭问题反馈");
    await waitFor(() => expect(counted()).toEqual([3, 2]));
    await pass(15_000);
    expect(counted()).toEqual([3, 2]);
  });

  it("shows what the panel showed when it closed, less what was ticked off, until it is counted again", async () => {
    const ticked = deferred();
    const counted = deferred();
    let written = false;
    const panel = await showPanel(
      [item, olderItem],
      http.get(summaryPath, async ({ response }) => {
        if (reads.length === 1) return response(200).json({ pending: 5 });
        const pending = written ? 4 : 5;
        await counted.promise;
        return response(200).json({ pending });
      }),
      http.patch("/api/v1/feedback/{feedbackId}", async ({ response }) => {
        await ticked.promise;
        written = true;
        return response(200).json({ ...item, resolved: true });
      }),
    );
    await userEvent.click((await cardOf(item.text)).getByRole("checkbox"));
    await press(panel, "关闭问题反馈");
    await badge(2);
    await waitFor(() => expect(readsOf(summaryPath)).toBe(2));
    ticked.resolve();
    await badge(1);
    counted.resolve();
    await badge(4);
  });
});

describe("清单与写入", () => {
  it.each(["重试", "提交"])("says that the list could not be read, and reads all of it on %s", async (button) => {
    let failing = true;
    const panel = await showPanel(
      [item, olderItem],
      http.get(listPath, ({ response }) =>
        failing ? response.untyped(refuse(503, "feedback_unavailable")) : undefined,
      ),
      http.post(listPath, ({ response }) => response(201).json(item)),
    );
    await panel.findByRole("heading", { name: "无法读取反馈" });
    panel.getByText("服务暂时不可用，请稍后重试");
    failing = false;
    await userEvent.type(panel.getByLabelText("新反馈内容"), item.text);
    await press(panel, button);
    await cardOf(olderItem.text);
    expect(panel.getByRole("tab", { name: "待处理 2" })).toBeVisible();
  });

  it("keeps what was just sent when a list read before it arrives late, and what is written on meanwhile", async () => {
    const [late, sent] = [deferred(), deferred()];
    let signal: AbortSignal | undefined;
    const first = await showPanel(
      [olderItem],
      http.get(listPath, async ({ request, response }) => {
        if (readsOf(listPath) === 1) return;
        signal = request.signal;
        await late.promise;
        return response(200).json({ items: [olderItem] });
      }),
      http.post(listPath, async ({ response }) => {
        await sent.promise;
        return response(201).json(item);
      }),
    );
    await cardOf(olderItem.text);
    await press(first, "关闭问题反馈");
    const panel = await openPanel();
    await waitFor(() => expect(signal).toBeDefined());
    const field = panel.getByLabelText("新反馈内容");
    await userEvent.type(field, item.text);
    await press(panel, "提交");
    await userEvent.type(field, "，下一条");
    sent.resolve();
    await cardOf(item.text);
    expect(field).toHaveValue(`${item.text}，下一条`);
    expect(signal?.aborted).toBe(true);
    await act(async () => late.resolve());
    await cardOf(item.text);
  });

  it("keeps an editor while a poll moves its item out of the filter", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    let resolved = false;
    const panel = await showPanel(() => [{ ...item, resolved }]);
    await press(await cardOf(item.text), "编辑反馈");
    const field = panel.getByLabelText("编辑反馈内容");
    await userEvent.type(field, "还在写");
    resolved = true;
    await pass(15_000);
    await panel.findByRole("tab", { name: "已处理 1" });
    expect(field).toBeInTheDocument();
    expect(field).toHaveValue(`${item.text}还在写`);
  });
});
