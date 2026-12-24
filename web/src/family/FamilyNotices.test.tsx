import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { http, server } from "../test/server";
import type { FamilyHint } from "./api";
import { destination, FamilyNotices } from "./FamilyNotices";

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
  afterEach(() => vi.useRealTimers());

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

  it("tells the server nothing when the notice hides itself, and shows it again when someone wakes the screen", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const seen: string[][] = [];
    server.use(
      http.get("/api/v1/family/hints", ({ response }) => response(200).json({ items: [request] })),
      http.post("/api/v1/family/hints/seen", async ({ request: sent, response }) => {
        seen.push((await sent.json()).keys);
        return response(204).empty();
      }),
    );
    const woken = new Set<() => void>();
    const onWake = (listener: () => void) => {
      woken.add(listener);
      return () => woken.delete(listener);
    };
    // Another account than above: the hints' cache lives as long as the page.
    render(<FamilyNotices account="user:dad" onWake={onWake} onOpen={vi.fn()} />);
    expect(await screen.findByText(/想以/)).toBeTruthy();

    // Nobody is at the local screen: the notice hides itself and stays away
    // through the next read, and the server still has the hint as untold.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(16_000);
    });
    expect(screen.queryByText(/想以/)).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(screen.queryByText(/想以/)).toBeNull();
    expect(seen).toEqual([]);

    // Someone wakes the screen and sees it.
    act(() => woken.forEach((listener) => listener()));
    expect(await screen.findByText(/想以/)).toBeTruthy();
    expect(seen).toEqual([]);
  });
});

describe("destination", () => {
  const dose: FamilyHint = {
    key: "vaccine:baby_2:dtap:2",
    kind: "vaccine",
    babyId: "baby_2",
    babyName: "二宝",
    vaccine: "百白破疫苗",
    dose: 2,
  };

  it("leads a join request to the family's members, before any dose", () => {
    expect(destination([dose, request])).toEqual({ board: "family" });
  });

  it("leads a dose coming due to that baby's vaccine schedule", () => {
    expect(destination([dose])).toEqual({ babyId: "baby_2", board: "vaccines" });
  });
});
