import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { forgetPeople, rememberPerson } from "../people/people";
import { memberShare, recipient, sharesHandlers } from "../test/handlers/shares";
import { http, server } from "../test/server";
import { SharesPanel } from "./SharesPanel";
import { SharesProvider } from "./SharesProvider";

afterEach(() => {
  forgetPeople();
  vi.useRealTimers();
});
async function tick(ms = 0) {
  await act(() => vi.advanceTimersByTimeAsync(ms));
  for (let i = 0; i < 20; i++) await act(() => vi.advanceTimersByTimeAsync(10));
}
const entry = (id: string, path: string, isDir = false) => ({ id, path, isDir, size: isDir ? 0 : 12 });
it("mounted list preserves typed top-level search, people updates, page dedup/order, live phase/date and receipt across identical and changed polls", async () => {
  vi.useFakeTimers();
  const now = new Date(2026, 11, 21, 23, 59, 55).getTime();
  vi.setSystemTime(now);
  rememberPerson({ id: "alice", username: "Alice", nickname: "旧昵称" });
  rememberPerson({ id: "carol", username: "Carol", nickname: "收件人旧名" });
  const first = memberShare({
    id: "list-first",
    createdAt: new Date(now - 300000).toISOString(),
    expiresAt: new Date(now + 6000).toISOString(),
    entries: [entry("d", "资料", true), entry("e", "资料/嵌套不参与搜索.txt"), entry("f", "年度计划.txt")],
    recipients: [recipient("bob", { lastMessage: 0 })],
  });
  const older = memberShare({
    id: "older",
    entries: [entry("older-file", "追加记录.txt")],
    recipients: [recipient("bob", { lastMessage: 0, viewedAt: new Date(now).toISOString() })],
  });
  const sent = memberShare({
    id: "sent",
    sender: { id: "bob", username: "Bob" },
    entries: [entry("sent-entry", "发送计划.txt")],
    recipients: [recipient("carol", { lastMessage: 0 })],
  });
  let sentData = sent,
    firstData = first;
  const calls: string[] = [];
  server.use(...sharesHandlers());
  server.use(
    http.get("/api/v1/shares", ({ query, response }) => {
      const direction = query.get("direction");
      const offset = Number(query.get("offset"));
      calls.push(direction + ":" + offset);
      if (direction === "sent") return response(200).json({ items: [sentData] });
      if (offset === 0) return response(200).json({ items: [firstData], nextOffset: 100 });
      return response(200).json({
        items: [{ ...firstData, entries: [entry("duplicate", "重叠不应出现.txt")] }, older],
      });
    }),
  );
  render(
    <SharesProvider active={false} userId="bob" windowVisible onOpen={() => undefined}>
      <SharesPanel />
    </SharesProvider>,
  );
  await tick();
  const list = within(screen.getByRole("navigation", { name: "分享列表" }));
  const search = screen.getByRole("searchbox", { name: "搜索分享" });
  const row = () => list.getByRole("button", { name: /旧昵称.*资料|新昵称.*资料/ });
  expect(row()).toHaveTextContent("资料 等 2 项");
  expect(row()).toHaveTextContent("新分享");
  expect(row()).toHaveTextContent("未读");
  const timeBefore = row().querySelector("time")?.textContent;
  expect(timeBefore).toBeTruthy();
  const change = (value: string) => fireEvent.change(search, { target: { value } });
  change("嵌套不参与搜索");
  expect(list.getByText("没有匹配的分享")).toBeVisible();
  change("年度计划");
  expect(row()).toBeVisible();
  change("  旧昵称  ");
  expect(row()).toBeVisible();
  act(() => rememberPerson({ id: "alice", username: "Alice", nickname: "新昵称" }));
  expect(list.getByText("没有匹配的分享")).toBeVisible();
  change("新昵称");
  expect(row()).toBeVisible();
  expect(calls).toEqual(["received:0"]);
  change("追加记录");
  expect(list.getByText("没有匹配的分享")).toBeVisible();
  fireEvent.click(list.getByRole("button", { name: "加载更多" }));
  await tick();
  expect(list.getByRole("button", { name: /追加记录/ })).toBeVisible();
  change("  ");
  expect(row()).toBeVisible();
  expect(list.getByRole("button", { name: /追加记录/ })).toBeVisible();
  expect(list.queryByText("重叠不应出现.txt")).toBeNull();
  expect(list.getAllByRole("button")).toHaveLength(2);
  await tick(6500);
  change(""); // Force an ordinary render; equal network data need not render by itself.
  expect(row()).toHaveTextContent("已到期");
  expect(row()).not.toHaveTextContent("未读");
  expect(row().querySelector("time")?.textContent).toBeTruthy();
  expect(row().querySelector("time")?.textContent).not.toBe(timeBefore);
  firstData = { ...firstData, entries: [entry("new", "替换后标题.txt")] };
  await tick(5500);
  expect(list.queryByText("资料 等 2 项")).toBeNull();
  expect(list.getByRole("button", { name: /替换后标题/ })).toBeVisible();
  expect(list.getByRole("button", { name: /追加记录/ })).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "我发出的分享" }));
  await tick();
  expect(list.getByRole("button", { name: /收件人旧名.*发送计划/ })).toHaveTextContent("未查看");
  change("收件人旧名");
  act(() => rememberPerson({ id: "carol", username: "Carol", nickname: "收件人新名" }));
  expect(list.getByText("没有匹配的分享")).toBeVisible();
  change("收件人新名");
  expect(list.getByRole("button", { name: /收件人新名.*发送计划/ })).toBeVisible();
  sentData = {
    ...sentData,
    recipients: [
      recipient("carol", { lastMessage: 0, viewedAt: new Date(now).toISOString(), saved: true, savedFiles: 2 }),
    ],
  };
  await tick(5500);
  expect(list.getByRole("button", { name: /收件人新名.*发送计划/ })).toHaveTextContent("已保存 2 个文件");
  fireEvent.click(screen.getByRole("button", { name: "清除搜索" }));
  expect(search).toHaveValue("");
  expect(list.getAllByRole("button")).toHaveLength(1);
});
