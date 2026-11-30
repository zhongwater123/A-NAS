import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { http, server } from "../test/server";
import type { FamilyHint } from "./api";
import { FamilyNotices } from "./FamilyNotices";

const request: FamilyHint = {
  key: "join:grandma",
  kind: "join_request",
  accountId: "g",
  username: "grandma",
  role: "外婆",
};

// comeBack is the page coming back into view, as when a guardian returns to
// a desktop left open.
const comeBack = () =>
  act(() => {
    window.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("focus"));
  });

describe("FamilyNotices", () => {
  it("shows a join request sent after the desktop opened, and keeps a dismissed one away", async () => {
    let hints: FamilyHint[] = [];
    const seen: string[][] = [];
    server.use(
      http.get("/api/v1/family/hints", ({ response }) => response(200).json({ items: hints })),
      http.post("/api/v1/family/hints/seen", async ({ request: sent, response }) => {
        const { keys } = await sent.json();
        seen.push(keys);
        hints = [];
        return response(204).empty();
      }),
    );
    const user = userEvent.setup();
    render(<FamilyNotices account="user:mom" onOpen={vi.fn()} />);
    // Nothing to tell when the desktop opens.
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(screen.queryByText(/想以/)).toBeNull();

    // grandma asks to join while mom's desktop stays open.
    hints = [request];
    await comeBack();
    expect(await screen.findByText("grandma想以“外婆”的身份加入家庭")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: /关闭|知道了/ }));
    expect(screen.queryByText(/想以/)).toBeNull();
    await vi.waitFor(() => expect(seen).toEqual([["join:grandma"]]));
    await comeBack();
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(screen.queryByText(/想以/)).toBeNull();
  });
});
