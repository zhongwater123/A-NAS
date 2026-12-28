import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { apiError, http, server } from "../test/server";
import type { CloakNotice } from "./api";
import { CloakNotices, summarize } from "./CloakNotices";

const link: CloakNotice = {
  key: "verify_link-1",
  kind: "verify_link",
  name: "Ava Sample",
  mine: true,
  brokerName: "Spokeo",
};
const cleoRefused: CloakNotice = {
  key: "rejected-1",
  kind: "rejected",
  name: "Cleo Sample",
  mine: false,
  brokerName: "Acxiom LLC",
};
const mailbox: CloakNotice = { key: "mailbox-1", kind: "mailbox", mine: true };
const review: CloakNotice = { key: "review-1", kind: "review", name: "Ava Sample", mine: true, brokerName: "Spokeo" };

// comeBack is the page coming back into view, as when a member returns to a
// desktop left open.
const comeBack = () =>
  act(() => {
    window.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("focus"));
  });
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 50)));

describe("summarize", () => {
  it("says each thing in the member's words, a minor's with their name, and the same line once", () => {
    expect(summarize([link, cleoRefused, mailbox, review, { ...review, key: "review-2" }])).toEqual([
      "Spokeo 要你点邮件里的确认链接",
      "Acxiom LLC 拒绝了删除（Cleo Sample）",
      "还没有填发信用的邮箱，删除信寄不出去",
      "有 Spokeo 的回信要你判断真假",
    ]);
  });

  it("sends the member to a broker that takes no email", () => {
    const task: CloakNotice = {
      key: "broker_task-1",
      kind: "broker_task",
      mine: true,
      brokerName: "Epsilon Data Management, LLC",
    };
    expect(summarize([task])).toEqual(["Epsilon Data Management, LLC 不收邮件，要你去它的网页提交删除请求"]);
  });

  it("says a letter that bounced can go again, and something of a kind it does not know", () => {
    const moved: CloakNotice = { key: "resend-1", kind: "resend", mine: true, brokerName: "ZoomInfo" };
    // A device newer than the page.
    const unknown = { ...moved, key: "later-1", kind: "later", brokerName: "Spokeo" } as unknown as CloakNotice;
    expect(summarize([moved, unknown])).toEqual(["ZoomInfo 换了收信地址，可以重寄了", "Spokeo 有一件事等你"]);
  });

  it("says a letter may have gone and a mailbox that cannot be read", () => {
    expect(
      summarize([
        { key: "unconfirmed-1", kind: "unconfirmed", mine: true, brokerName: "TruthFinder, LLC" },
        { key: "mailbox_unreadable-1", kind: "mailbox_unreadable", mine: true },
      ]),
    ).toEqual([
      "给 TruthFinder, LLC 的信可能已寄出，去你邮箱的“已发送”里看一眼",
      "读不了你的发信邮箱，经纪商的回信收不进来",
    ]);
  });
});

describe("CloakNotices", () => {
  afterEach(() => vi.useRealTimers());

  it("shows three lines and how many more, and once closed tells the device and shows them on no visit again", async () => {
    let notices = [link, cleoRefused, mailbox, review];
    const seen: string[][] = [];
    server.use(
      http.get("/api/v1/cloak/notices", ({ response }) => response(200).json({ items: notices })),
      http.post("/api/v1/cloak/notices/seen", async ({ request, response }) => {
        seen.push((await request.json()).keys);
        notices = [];
        return response(204).empty();
      }),
    );
    const user = userEvent.setup();
    render(<CloakNotices account="user:ava" shared={false} onOpen={vi.fn()} />);
    expect(await screen.findByText("Spokeo 要你点邮件里的确认链接")).toBeTruthy();
    expect(screen.getByText("Acxiom LLC 拒绝了删除（Cleo Sample）")).toBeTruthy();
    expect(screen.getByText("另有 1 件")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "关闭" }));
    expect(screen.queryByText(/Spokeo/)).toBeNull();
    await vi.waitFor(() => expect(seen).toEqual([["verify_link-1", "rejected-1", "mailbox-1", "review-1"]]));
    await comeBack();
    await settle();
    expect(screen.queryByText(/Spokeo/)).toBeNull();
  });

  it("tells the device about many notices 200 at a time, as many as it takes", async () => {
    const many: CloakNotice[] = Array.from({ length: 450 }, (_, i) => ({ ...review, key: `review-${i}` }));
    const seen: string[][] = [];
    server.use(
      http.get("/api/v1/cloak/notices", ({ response }) => response(200).json({ items: many })),
      http.post("/api/v1/cloak/notices/seen", async ({ request, response }) => {
        const keys = (await request.json()).keys;
        if (keys.length > 200) return response(400).json(apiError("invalid", "at most 200 keys"));
        seen.push(keys);
        return response(204).empty();
      }),
    );
    const user = userEvent.setup();
    render(<CloakNotices account="user:ava-many" shared={false} onOpen={vi.fn()} />);
    await user.click(await screen.findByRole("button", { name: "关闭" }));
    await vi.waitFor(() => expect(seen.flat().sort()).toEqual(many.map((notice) => notice.key).sort()));
    expect(seen.map((keys) => keys.length).sort((a, b) => a - b)).toEqual([50, 200, 200]);
  });

  it("opens the settings from 去看看 and tells the device", async () => {
    const seen: string[][] = [];
    server.use(
      http.get("/api/v1/cloak/notices", ({ response }) => response(200).json({ items: [cleoRefused] })),
      http.post("/api/v1/cloak/notices/seen", async ({ request, response }) => {
        seen.push((await request.json()).keys);
        return response(204).empty();
      }),
    );
    const onOpen = vi.fn();
    const user = userEvent.setup();
    render(<CloakNotices account="user:ava-open" shared={false} onOpen={onOpen} />);
    await user.click(await screen.findByRole("button", { name: /去看看/ }));
    expect(onOpen).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(seen).toEqual([["rejected-1"]]));
  });

  it("on the local console says only how many, tells the device nothing when closed or hidden, and shows again when someone wakes the screen", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const seen: string[][] = [];
    server.use(
      http.get("/api/v1/cloak/notices", ({ response }) => response(200).json({ items: [link, cleoRefused] })),
      http.post("/api/v1/cloak/notices/seen", async ({ request, response }) => {
        seen.push((await request.json()).keys);
        return response(204).empty();
      }),
    );
    const woken = new Set<() => void>();
    const onWake = (listener: () => void) => {
      woken.add(listener);
      return () => woken.delete(listener);
    };
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(<CloakNotices account="user:ava-console" shared onWake={onWake} onOpen={vi.fn()} />);
    expect(await screen.findByText("斗篷里有 2 件事等你")).toBeTruthy();
    expect(screen.queryByText(/Spokeo|Cleo|Acxiom/)).toBeNull();

    await user.click(screen.getByRole("button", { name: "关闭" }));
    expect(screen.queryByText(/斗篷里有/)).toBeNull();
    act(() => woken.forEach((listener) => listener()));
    expect(await screen.findByText("斗篷里有 2 件事等你")).toBeTruthy();

    // Nobody is at the screen: it hides itself and stays away through the next read.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(16_000);
    });
    expect(screen.queryByText(/斗篷里有/)).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(screen.queryByText(/斗篷里有/)).toBeNull();
    expect(seen).toEqual([]);
  });

  it("stops asking a device that has the cloak off", async () => {
    let asked = 0;
    server.use(
      http.get("/api/v1/cloak/notices", ({ response }) => {
        asked++;
        return response(503).json(apiError("cloak_unavailable"));
      }),
    );
    render(<CloakNotices account="user:off" shared={false} onOpen={vi.fn()} />);
    await vi.waitFor(() => expect(asked).toBe(1));
    await comeBack();
    await settle();
    expect(asked).toBe(1);
    expect(screen.queryByRole("status")).toBeNull();
  });
});
