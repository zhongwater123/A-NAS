import { act, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";

import { http } from "../test/server";
import type { FamilyHint } from "./api";
import { destination, FamilyNotices, summarize } from "./FamilyNotices";
import { accepted, press, reads, serve, setupFamily, writes } from "./testFamily";

setupFamily();

const request: FamilyHint = {
  key: "join:grandma",
  kind: "join_request",
  accountId: "g",
  username: "grandma",
  role: "外婆",
};
const asks = "grandma想以“外婆”的身份加入家庭";
const serveHints = (hints: () => FamilyHint[]) =>
  serve(
    {},
    http.get("/api/v1/family/hints", ({ response }) => response(200).json({ items: hints() })),
    accepted,
  );

// Each test signs in another account: the hints' cache lives as long as the page.
it.each([
  { button: "关闭", opened: [] },
  { button: "去看看", opened: [[{ board: "family" }]] },
])("shows a request made while the desktop is open, and tells the server it was seen on $button", async (row) => {
  let hints: FamilyHint[] = [];
  serveHints(() => hints);
  const onOpen = vi.fn();
  render(<FamilyNotices account={`user:${row.button}`} onOpen={onOpen} />);
  await waitFor(() => expect(reads).toEqual(["/api/v1/family/hints"]));
  expect(screen.queryByRole("status")).toBeNull();

  hints = [request];
  // A guardian comes back to the desktop left open.
  act(() => void window.dispatchEvent(new Event("visibilitychange")));
  expect(await screen.findByText(asks)).toBeVisible();
  await press(screen, row.button);
  expect(screen.queryByText(asks)).toBeNull();
  expect(onOpen.mock.calls).toEqual(row.opened);
  await waitFor(() => expect(writes).toEqual([["POST /api/v1/family/hints/seen", { keys: ["join:grandma"] }]]));
});

it("tells the server nothing when it hides by itself, and shows again when someone wakes the screen", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  serveHints(() => [request]);
  let wake = () => {};
  const onWake = (listener: () => void) => {
    wake = listener;
    return () => {};
  };
  render(<FamilyNotices account="user:dad" onWake={onWake} onOpen={vi.fn()} />);
  expect(await screen.findByText(asks)).toBeVisible();
  // Nobody is at the local screen: it stays away through the next read.
  await act(() => vi.advanceTimersByTimeAsync(16_000));
  expect(screen.queryByText(asks)).toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  expect(reads).toHaveLength(2);
  expect(screen.queryByText(asks)).toBeNull();
  act(() => wake());
  expect(await screen.findByText(asks)).toBeVisible();
  expect(writes).toEqual([]);
});

const dose = (babyId: string, babyName: string, number: number): FamilyHint => ({
  key: `vaccine:${babyId}:${number}`,
  kind: "vaccine",
  babyId,
  babyName,
  vaccine: "百白破疫苗",
  dose: number,
});
it.each<{ hints: FamilyHint[]; lines: string[]; leads: ReturnType<typeof destination> }>([
  { hints: [], lines: [], leads: {} },
  {
    hints: [dose("b2", "二宝", 2), dose("b1", "小米粒", 1), dose("b1", "小米粒", 2)],
    lines: ["二宝的百白破疫苗第 2 剂快到接种时间了", "小米粒有 2 剂疫苗可以预约接种"],
    leads: { babyId: "b2", board: "vaccines" },
  },
  {
    hints: [dose("b2", "二宝", 2), request],
    lines: ["二宝的百白破疫苗第 2 剂快到接种时间了", asks],
    leads: { board: "family" },
  },
  { hints: [request, request], lines: ["2 位家人申请加入家庭"], leads: { board: "family" } },
])("says $lines", ({ hints, lines, leads }) => {
  expect(summarize(hints)).toEqual(lines);
  expect(destination(hints)).toEqual(leads);
});
