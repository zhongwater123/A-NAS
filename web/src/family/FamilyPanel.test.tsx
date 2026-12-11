import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import type { FamilyRecordInput } from "../api.generated";
import { session } from "../test/fixtures";
import {
  emptySchedule,
  familyBaby,
  familyCatalog,
  familyHandlers,
  familyOverview,
  familyRecord,
} from "../test/handlers/family";
import { asset, photosHandlers, privateLibrary, sharedLibrary } from "../test/handlers/photos";
import { sizedScrollers } from "../test/layout";
import { http, server } from "../test/server";
import { fixToday } from "../test/today";
import * as familyAPI from "./api";
import { summarize } from "./FamilyNotices";
import { FamilyPanel } from "./FamilyPanel";
import { isoDate } from "./format";

fixToday();

// daysFromToday is a date relative to the day the test runs.
const daysFromToday = (days: number) => {
  const date = new Date();
  date.setDate(date.getDate() + days);
  return isoDate(date);
};

// Radix places its menus with ResizeObserver and pointer capture, and motion
// raises records as they scroll into view with IntersectionObserver; jsdom
// has none of them. Nothing here ever scrolls into view, so recordings keep
// their drawn bars and never decode.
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

// The NAS LAN entry is HTTP: getRandomValues exists, randomUUID does not.
// Every case runs as there; the window once failed on LAN HTTP alone.
const getRandomValues = crypto.getRandomValues.bind(crypto);
beforeEach(() => {
  vi.stubGlobal("crypto", { getRandomValues });
  setSession(
    session(
      { id: "user:mom", username: "mom", role: "member" },
      { csrfToken: "csrf", expiresAt: "2026-11-01T00:00:00Z" },
    ),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function holdFamilyResponse() {
  let reply: (response: Response) => void = () => undefined;
  const pending = new Promise<Response>((resolve) => {
    reply = resolve;
  });
  return { pending, reply };
}

describe("FamilyPanel", () => {
  it.each([
    { name: "overview fails", overviewFailures: 1, catalogFailures: 0 },
    { name: "catalog fails", overviewFailures: 0, catalogFailures: 1 },
    { name: "both fail", overviewFailures: 1, catalogFailures: 1 },
    { name: "the first retry also fails", overviewFailures: 2, catalogFailures: 2 },
  ])("retries opening the panel when $name", async ({ overviewFailures, catalogFailures }) => {
    const reads = { overview: 0, catalog: 0 };
    server.use(
      http.untyped.get(window.location.origin + "/api/v1/family", () =>
        ++reads.overview <= overviewFailures ? HttpResponse.error() : HttpResponse.json(familyOverview({ babies: [] })),
      ),
      http.untyped.get(window.location.origin + "/api/v1/family/catalog", () =>
        ++reads.catalog <= catalogFailures ? HttpResponse.error() : HttpResponse.json(familyCatalog),
      ),
    );
    render(<FamilyPanel userId="user:mom" onShowPhoto={vi.fn()} />);
    const failures = Math.max(overviewFailures, catalogFailures);
    for (let attempt = 1; attempt <= failures; attempt++) {
      const retry = await screen.findByRole("button", { name: "重试" });
      await waitFor(() => expect(reads).toEqual({ overview: attempt, catalog: attempt }));
      fireEvent.click(retry);
    }
    expect(await screen.findByRole("heading", { name: "还没有宝宝" })).toBeVisible();
    expect(reads).toEqual({ overview: failures + 1, catalog: failures + 1 });
  });

  it("keeps an initial catalog failure visible with an intent, then opens the latest requested channel on retry", async () => {
    const second = familyBaby({ id: "baby_2", name: "二宝", nickname: "" });
    server.use(...familyHandlers({ overview: familyOverview({ babies: [familyBaby(), second] }) }));
    const held = holdFamilyResponse();
    server.use(http.untyped.get(window.location.origin + "/api/v1/family/catalog", () => held.pending, { once: true }));
    const overviewReads = vi.spyOn(familyAPI, "getFamily");
    const catalogReads = vi.spyOn(familyAPI, "getCatalog");
    const handled = vi.fn();
    const props = { userId: "user:mom", onShowPhoto: vi.fn(), onIntentHandled: handled };
    const older = { babyId: "baby_1" };
    const latest = { babyId: "baby_2" };
    const panel = render(<FamilyPanel {...props} intent={older} />);
    panel.rerender(<FamilyPanel {...props} intent={latest} />);
    // Both the mount and any independent intent reads have settled before
    // the catalog fails, so an intent cannot hide that error.
    await act(async () => {
      await Promise.all(overviewReads.mock.results.map(({ value }) => value));
      held.reply(HttpResponse.error());
      await catalogReads.mock.results[0]?.value.catch(() => undefined);
    });
    const retry = screen.getByRole("button", { name: "重试" });
    expect(handled).not.toHaveBeenCalled();
    expect(overviewReads).toHaveBeenCalledTimes(1);

    fireEvent.click(retry);
    expect(await screen.findByRole("complementary", { name: "二宝的资料" })).toBeVisible();
    expect(handled.mock.calls).toEqual([[latest]]);
    expect(overviewReads).toHaveBeenCalledTimes(2);
    expect(catalogReads).toHaveBeenCalledTimes(2);
  });

  it("keeps a successful join when an older intent read finishes late without reloading the catalog", async () => {
    const outside = familyOverview({ me: { status: "none", guardian: false }, members: [], babies: [] });
    server.use(...familyHandlers({ overview: outside }));
    const overviewReads = vi.spyOn(familyAPI, "getFamily");
    const catalogReads = vi.spyOn(familyAPI, "getCatalog");
    const handled = vi.fn();
    const props = { userId: "user:mom", onShowPhoto: vi.fn(), onIntentHandled: handled };
    const panel = render(<FamilyPanel {...props} />);
    await screen.findByRole("heading", { name: "加入家庭中心" });
    expect(overviewReads).toHaveBeenCalledTimes(1);
    expect(catalogReads).toHaveBeenCalledTimes(1);

    const held = holdFamilyResponse();
    const reached = vi.fn();
    server.use(
      http.untyped.get(
        window.location.origin + "/api/v1/family",
        () => {
          reached();
          return held.pending;
        },
        { once: true },
      ),
    );
    const intent = { babyId: "baby_1" };
    panel.rerender(<FamilyPanel {...props} intent={intent} />);
    await waitFor(() => expect(reached).toHaveBeenCalledOnce());
    server.use(
      http.get("/api/v1/family", ({ response }) =>
        response(200).json({ ...outside, me: { status: "pending", role: "妈妈", guardian: false } }),
      ),
      http.post("/api/v1/family/join", ({ response }) =>
        response(200).json({ status: "pending", role: "妈妈", guardian: false }),
      ),
    );
    try {
      await userEvent.click(screen.getByRole("radio", { name: "妈妈" }));
      await userEvent.click(screen.getByRole("button", { name: "申请加入" }));
      expect(await screen.findByText("等待家长批准")).toBeVisible();
    } finally {
      await act(async () => {
        held.reply(HttpResponse.json(outside));
        await overviewReads.mock.results[1]?.value;
      });
    }
    expect(screen.getByText("等待家长批准")).toBeVisible();
    expect(handled.mock.calls).toEqual([[intent]]);
    expect(overviewReads).toHaveBeenCalledTimes(3);
    expect(catalogReads).toHaveBeenCalledTimes(1);
  });

  it.each(["fails", "is withdrawn"] as const)(
    "keeps an accepted profile edit when a later intent read %s",
    async (outcome) => {
      const old = familyBaby({ nickname: "" });
      const saved = { ...old, name: "新名字", version: 2 };
      const changed = vi.fn();
      server.use(
        ...familyHandlers({ overview: familyOverview({ babies: [old] }) }),
        http.patch("/api/v1/family/babies/{babyId}", async ({ request, response }) => {
          changed(await request.json());
          return response(200).json(saved);
        }),
      );
      const reads = vi.spyOn(familyAPI, "getFamily");
      const handled = vi.fn();
      const props = { userId: "user:mom", onShowPhoto: vi.fn(), onIntentHandled: handled };
      const panel = render(<FamilyPanel {...props} />);
      const held = holdFamilyResponse();
      const laterRead = holdFamilyResponse();
      const reached = vi.fn();
      const laterReached = vi.fn();
      await userEvent.click(await screen.findByRole("button", { name: "编辑宝宝资料" }));
      server.use(
        http.untyped.get(
          window.location.origin + "/api/v1/family",
          () => {
            reached();
            return held.pending;
          },
          { once: true },
        ),
      );
      try {
        const edit = screen.getByRole("dialog", { name: "宝宝资料" });
        fireEvent.change(within(edit).getByLabelText("姓名"), { target: { value: saved.name } });
        await userEvent.click(within(edit).getByRole("button", { name: "保存" }));
        await waitFor(() => expect(reached).toHaveBeenCalledOnce());
        expect(changed).toHaveBeenCalledWith(expect.objectContaining({ name: saved.name }));
        server.use(
          http.untyped.get(
            window.location.origin + "/api/v1/family",
            () => {
              laterReached();
              return outcome === "fails" ? HttpResponse.error() : laterRead.pending;
            },
            { once: true },
          ),
        );
        const intent = { babyId: old.id };
        panel.rerender(<FamilyPanel {...props} intent={intent} />);
        if (outcome === "fails") {
          await waitFor(() => expect(handled).toHaveBeenCalledWith(intent));
        } else {
          await waitFor(() => expect(laterReached).toHaveBeenCalledOnce());
          panel.rerender(<FamilyPanel {...props} />);
          await act(async () => {
            laterRead.reply(HttpResponse.json(familyOverview({ babies: [old] })));
            await reads.mock.results[2]?.value;
          });
          expect(handled).not.toHaveBeenCalled();
        }
      } finally {
        await act(async () => {
          laterRead.reply(HttpResponse.error());
          held.reply(HttpResponse.json(familyOverview({ babies: [saved] })));
          await reads.mock.results[1]?.value;
        });
      }
      expect(screen.getByRole("complementary", { name: "新名字的资料" })).toBeVisible();
    },
  );

  it("opens a later cold intent using a fresh family overview", async () => {
    const first = familyBaby();
    const second = familyBaby({ id: "baby_2", name: "二宝", nickname: "" });
    server.use(...familyHandlers({ overview: familyOverview({ babies: [first] }) }));
    const heldCatalog = holdFamilyResponse();
    const heldFresh = holdFamilyResponse();
    server.use(
      http.untyped.get(window.location.origin + "/api/v1/family/catalog", () => heldCatalog.pending, { once: true }),
    );
    const overviewReads = vi.spyOn(familyAPI, "getFamily");
    const catalogReads = vi.spyOn(familyAPI, "getCatalog");
    const handled = vi.fn();
    const props = { userId: "user:mom", onShowPhoto: vi.fn(), onIntentHandled: handled };
    const panel = render(<FamilyPanel {...props} />);
    await act(async () => {
      await overviewReads.mock.results[0]?.value;
    });
    server.use(http.untyped.get(window.location.origin + "/api/v1/family", () => heldFresh.pending, { once: true }));
    const intent = { babyId: second.id };
    panel.rerender(<FamilyPanel {...props} intent={intent} />);
    await act(async () => {
      heldCatalog.reply(HttpResponse.json(familyCatalog));
      await catalogReads.mock.results[0]?.value;
    });
    await act(async () => {
      heldFresh.reply(HttpResponse.json(familyOverview({ babies: [first, second] })));
      await overviewReads.mock.results[1]?.value;
    });
    expect(await screen.findByRole("complementary", { name: "二宝的资料" })).toBeVisible();
    expect(handled).toHaveBeenCalledExactlyOnceWith(intent);
    expect(overviewReads).toHaveBeenCalledTimes(2);
    expect(catalogReads).toHaveBeenCalledTimes(1);
  });

  it("falls back after a deleted channel intent overtakes deletion refresh", async () => {
    const gone = familyBaby({ nickname: "" });
    const kept = familyBaby({ id: "baby_2", name: "二宝", nickname: "" });
    const afterDeletion = familyOverview({ babies: [kept] });
    const deleted = vi.fn();
    server.use(
      ...familyHandlers({ overview: familyOverview({ babies: [gone, kept] }) }),
      http.delete("/api/v1/family/babies/{babyId}", ({ params, response }) => {
        deleted(params.babyId);
        return response(204).empty();
      }),
    );
    const reads = vi.spyOn(familyAPI, "getFamily");
    const handled = vi.fn();
    const props = { userId: "user:mom", onShowPhoto: vi.fn(), onIntentHandled: handled };
    const panel = render(<FamilyPanel {...props} />);
    const held = holdFamilyResponse();
    const reached = vi.fn();
    await userEvent.click(await screen.findByRole("button", { name: "编辑宝宝资料" }));
    server.use(
      http.untyped.get(
        window.location.origin + "/api/v1/family",
        () => {
          reached();
          return held.pending;
        },
        { once: true },
      ),
    );
    try {
      await userEvent.click(screen.getByRole("button", { name: "删除频道" }));
      const confirmation = await screen.findByRole("dialog", { name: `删除${gone.name}的频道` });
      fireEvent.change(within(confirmation).getByRole("textbox"), { target: { value: gone.name } });
      await userEvent.click(within(confirmation).getByRole("button", { name: "删除" }));
      await waitFor(() => expect(reached).toHaveBeenCalledOnce());
      expect(deleted).toHaveBeenCalledWith(gone.id);
      // Both reads report the same remaining baby, but the intent reply arrives first.
      server.use(http.get("/api/v1/family", ({ response }) => response(200).json(afterDeletion)));
      const intent = { babyId: gone.id };
      panel.rerender(<FamilyPanel {...props} intent={intent} />);
      await waitFor(() => expect(handled).toHaveBeenCalledExactlyOnceWith(intent));
    } finally {
      await act(async () => {
        held.reply(HttpResponse.json(afterDeletion));
        await reads.mock.results[1]?.value;
      });
    }
    const rail = screen.getByRole("navigation", { name: "宝宝" });
    expect(within(rail).getByRole("button", { name: "二宝" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("complementary", { name: "二宝的资料" })).toBeVisible();
  });

  it("does not finish a pending open after closing the window", async () => {
    server.use(...familyHandlers());
    const held = holdFamilyResponse();
    const started = vi.fn();
    server.use(
      http.untyped.get(
        window.location.origin + "/api/v1/family/catalog",
        () => {
          started();
          return held.pending;
        },
        { once: true },
      ),
    );
    const catalogReads = vi.spyOn(familyAPI, "getCatalog");
    const handled = vi.fn();
    const panel = render(
      <FamilyPanel userId="user:mom" onShowPhoto={vi.fn()} intent={{ babyId: "baby_1" }} onIntentHandled={handled} />,
    );
    try {
      await waitFor(() => expect(started).toHaveBeenCalledOnce());
      panel.unmount();
      server.use(...familyHandlers({ overview: familyOverview({ babies: [] }) }));
      render(<FamilyPanel userId="user:mom" onShowPhoto={vi.fn()} />);
      expect(await screen.findByRole("heading", { name: "还没有宝宝" })).toBeVisible();
    } finally {
      await act(async () => {
        held.reply(HttpResponse.json(familyCatalog));
        await catalogReads.mock.results[0]?.value;
      });
    }
    expect(handled).not.toHaveBeenCalled();
    expect(screen.getByRole("heading", { name: "还没有宝宝" })).toBeVisible();
  });

  it("releases a microphone granted after the recording dialog closes", async () => {
    const stop = vi.fn();
    let grant!: (stream: MediaStream) => void;
    const request = vi.fn(
      () =>
        new Promise<MediaStream>((resolve) => {
          grant = resolve;
        }),
    );
    vi.stubGlobal("isSecureContext", true);
    vi.stubGlobal("MediaRecorder", class {});
    const previous = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: request } });
    try {
      server.use(...familyHandlers());
      const panel = render(<FamilyPanel userId="user:mom" onShowPhoto={vi.fn()} />);
      const side = await screen.findByRole("complementary", { name: "小米粒的资料" });
      await userEvent.click(within(side).getByRole("button", { name: "录音" }));
      const start = await screen.findByRole("button", { name: "开始录音" });
      await userEvent.dblClick(start);
      expect(request).toHaveBeenCalledTimes(1);
      panel.unmount();
      grant({ getTracks: () => [{ stop }] } as unknown as MediaStream);
      await waitFor(() => expect(stop).toHaveBeenCalledOnce());
    } finally {
      if (previous) Object.defineProperty(navigator, "mediaDevices", previous);
      else Reflect.deleteProperty(navigator, "mediaDevices");
    }
  });

  it("lets an account outside the family ask to join with a role", async () => {
    let asked = "";
    const outside = familyOverview({ me: { status: "none", guardian: false }, members: [], babies: [] });
    server.use(
      ...familyHandlers({ overview: outside }),
      http.post("/api/v1/family/join", async ({ request, response }) => {
        asked = (await request.json()).role;
        return response(200).json({ status: "pending", role: asked, guardian: false });
      }),
    );
    render(<FamilyPanel userId="user:mom" onShowPhoto={vi.fn()} />);
    expect(await screen.findByRole("heading", { name: "加入家庭中心" })).toBeTruthy();
    const join = screen.getByRole("button", { name: "申请加入" });
    expect((join as HTMLButtonElement).disabled).toBe(true);
    await userEvent.click(screen.getByRole("radio", { name: "其他" }));
    await userEvent.type(screen.getByRole("textbox", { name: "自己填写称呼" }), "舅舅");
    // Once asked, the window shows the request waiting.
    server.use(
      http.get("/api/v1/family", ({ response }) =>
        response(200).json({ ...outside, me: { status: "pending", role: "舅舅", guardian: false } }),
      ),
    );
    await userEvent.click(join);
    expect(asked).toBe("舅舅");
    expect(await screen.findByText("等待家长批准")).toBeTruthy();
  });

  it("shows the baby, what is due and the channel's records", async () => {
    server.use(
      ...familyHandlers({
        records: [
          familyRecord(),
          familyRecord({ id: "rec_2", kind: "measurement", text: "", measurement: { heightCm: 66, weightKg: 7.2 } }),
        ],
        schedule: {
          ...emptySchedule,
          doses: [
            {
              code: "dtap",
              name: "百白破疫苗",
              dose: 2,
              programme: true,
              ageLabel: "4月龄",
              dueDate: daysFromToday(-10),
              status: "available",
            },
          ],
        },
      }),
    );
    render(<FamilyPanel userId="user:mom" onShowPhoto={vi.fn()} />);
    const side = await screen.findByRole("complementary", { name: "小米粒的资料" });
    expect(within(side).getByRole("heading", { name: /小米粒/ })).toBeTruthy();
    expect(
      within(side).getByText((_, node) => node?.tagName === "P" && node.textContent === "7 个月 14 天"),
    ).toBeTruthy();
    expect(await within(side).findByRole("button", { name: "记录百白破疫苗第 2 剂" })).toBeTruthy();
    // The records sit in the month of life they happened in.
    const month = await screen.findByRole("region", { name: "7 个月" });
    expect(within(month).getByText("今天第一次笑出了声")).toBeTruthy();
    const measurement = within(month).getByText("身长").closest("article")!;
    expect(within(measurement).getByText(/7.20/)).toBeTruthy();
    // 66 cm at 7 months 13 days lies between the fixture's P25 and P50.
    expect(await within(measurement).findByText("P25—P50")).toBeTruthy();
  });

  it("opens a record's comments and adds one", async () => {
    let said = "";
    server.use(
      ...familyHandlers({ records: [familyRecord()] }),
      http.post("/api/v1/family/records/{recordId}/comments", async ({ request, response }) => {
        said = (await request.json()).text;
        return response(201).json({
          id: "c_1",
          recordId: "rec_1",
          text: said,
          authorId: "user:mom",
          authorName: "mom",
          createdAt: "2026-10-29T10:00:00Z",
        });
      }),
    );
    render(<FamilyPanel userId="user:mom" onShowPhoto={vi.fn()} />);
    await screen.findByText("今天第一次笑出了声");
    await userEvent.click(screen.getByRole("button", { name: "留言" }));
    await userEvent.type(screen.getByRole("textbox", { name: "留言" }), "妈，辛苦了{Enter}");
    await waitFor(() => expect(said).toBe("妈，辛苦了"));
    expect(await screen.findByText("妈，辛苦了")).toBeTruthy();
  });

  it("writes a journal entry and shows it at the top", async () => {
    let added: FamilyRecordInput | undefined;
    const written = familyRecord({ id: "rec_new", text: "外婆来看你了", authorId: "user:mom", authorName: "mom" });
    server.use(
      ...familyHandlers(),
      http.post("/api/v1/family/babies/{babyId}/records", async ({ request, response }) => {
        added = await request.json();
        return response(201).json(written);
      }),
    );
    render(<FamilyPanel userId="user:mom" onShowPhoto={vi.fn()} />);
    await screen.findByText("还没有记录");
    const side = screen.getByRole("complementary", { name: "小米粒的资料" });
    await userEvent.click(within(side).getByRole("button", { name: "日志" }));
    const dialog = await screen.findByRole("dialog", { name: "记录日志" });
    await userEvent.type(within(dialog).getByRole("textbox", { name: "内容" }), "外婆来看你了");
    server.use(
      http.get("/api/v1/family/babies/{babyId}/records", ({ response }) => response(200).json({ records: [written] })),
    );
    await userEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(added?.kind).toBe("journal"));
    expect(added?.text).toBe("外婆来看你了");
    expect(added?.requestKey).toBeTruthy();
    expect(await screen.findByText("外婆来看你了")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("leaves and takes back a reaction with one tap", async () => {
    const calls: string[] = [];
    server.use(
      ...familyHandlers({ records: [familyRecord()] }),
      http.put("/api/v1/family/records/{recordId}/reactions/{reaction}", ({ params, response }) => {
        calls.push(`put ${params.reaction}`);
        return response(200).json({ items: [{ name: "heart", accountIds: ["user:grandma", "user:mom"] }] });
      }),
      http.delete("/api/v1/family/records/{recordId}/reactions/{reaction}", ({ params, response }) => {
        calls.push(`delete ${params.reaction}`);
        return response(200).json({ items: [{ name: "heart", accountIds: ["user:grandma"] }] });
      }),
    );
    render(<FamilyPanel userId="user:mom" onShowPhoto={vi.fn()} />);
    await screen.findByText("今天第一次笑出了声");
    await userEvent.click(screen.getByRole("button", { name: "表情回应" }));
    await userEvent.click(await screen.findByRole("button", { name: "回应 ❤️" }));
    const mine = await screen.findByRole("button", { name: /^❤️ 2/, pressed: true });
    await waitFor(() => expect(calls).toEqual(["put heart"]));
    await userEvent.click(mine);
    expect(await screen.findByRole("button", { name: /^❤️ 1/, pressed: false })).toBeTruthy();
    expect(calls).toEqual(["put heart", "delete heart"]);
  });

  it("opens a record's photos in the window's viewer", async () => {
    const onShowPhoto = vi.fn();
    server.use(
      ...familyHandlers({
        records: [
          familyRecord({
            kind: "photos",
            text: "公园散步",
            photos: [
              { assetId: "asset:1", video: false, role: "album" },
              { assetId: "asset:2", video: false, role: "album" },
            ],
          }),
        ],
      }),
      http.get("/api/v1/photos/assets/{assetId}", ({ params, response }) =>
        response(200).json(asset(String(params.assetId))),
      ),
    );
    render(<FamilyPanel userId="user:mom" onShowPhoto={onShowPhoto} />);
    await userEvent.click(await screen.findByRole("button", { name: "查看第 1 张照片" }));
    const viewer = await screen.findByRole("dialog", { name: "1 / 2" });
    await userEvent.keyboard("{ArrowRight}");
    expect(await within(viewer).findByRole("heading", { name: "2 / 2" })).toBeTruthy();
    await userEvent.click(within(viewer).getByRole("button", { name: "在相册中打开" }));
    expect(onShowPhoto).toHaveBeenCalledWith("asset:2");
    await userEvent.click(within(viewer).getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("writes today's journal from the line at the top of the timeline", async () => {
    let added: FamilyRecordInput | undefined;
    const written = familyRecord({ id: "rec_quick", text: "第一次自己翻身", authorId: "user:mom", authorName: "mom" });
    server.use(
      ...familyHandlers(),
      http.post("/api/v1/family/babies/{babyId}/records", async ({ request, response }) => {
        added = await request.json();
        return response(201).json(written);
      }),
    );
    render(<FamilyPanel userId="user:mom" onShowPhoto={vi.fn()} />);
    const line = await screen.findByRole("textbox", { name: "写日志" });
    await userEvent.type(line, "第一次自己翻身");
    server.use(
      http.get("/api/v1/family/babies/{babyId}/records", ({ response }) => response(200).json({ records: [written] })),
    );
    await userEvent.keyboard("{Control>}{Enter}{/Control}");
    await waitFor(() =>
      expect(added).toMatchObject({ kind: "journal", text: "第一次自己翻身", occurredOn: "2026-10-12" }),
    );
    expect(await screen.findByText("第一次自己翻身", { selector: "blockquote" })).toBeTruthy();
  });

  it("starts a photo record from files dropped on the channel", async () => {
    server.use(...familyHandlers());
    render(<FamilyPanel userId="user:mom" onShowPhoto={vi.fn()} />);
    const side = await screen.findByRole("complementary", { name: "小米粒的资料" });
    const channel = side.parentElement!;
    const clip = new File(["clip"], "clip.mp4", { type: "video/mp4" });
    const dataTransfer = { files: [clip], types: ["Files"] };
    fireEvent.dragEnter(channel, { dataTransfer });
    expect(await screen.findByText(/松开以添加到米米的时间线/)).toBeTruthy();
    fireEvent.drop(channel, { dataTransfer });
    const dialog = await screen.findByRole("dialog", { name: "记录照片视频" });
    expect(within(dialog).getByText("clip.mp4")).toBeTruthy();
  });

  describe("从相册选择", () => {
    // The photo grid lays out only in an element of some size.
    sizedScrollers({ height: 600, width: 900 });

    it("adds photos from both libraries, leaving out what the channel has and copying the member's own", async () => {
      let added: FamilyRecordInput | undefined;
      const copied: Array<{ assetId: string; libraryId: string }> = [];
      const shared = (id: string) => asset(id, { libraryId: sharedLibrary.id });
      server.use(
        ...familyHandlers(),
        ...photosHandlers({
          libraries: () => [sharedLibrary, { ...privateLibrary, ownerUserId: "user:mom" }],
          timelines: {
            [sharedLibrary.id]: () => [shared("photo:s1"), shared("photo:s2")],
            [privateLibrary.id]: () => [asset("photo:p1"), asset("photo:p2", { sharedCopy: "photo:s3" })],
          },
        }),
        http.post("/api/v1/family/babies/{babyId}/album/contains", async ({ request, response }) =>
          response(200).json({ assetIds: (await request.json()).assetIds.filter((id) => id === "photo:s1") }),
        ),
        http.post("/api/v1/photos/assets/{assetId}/copies", async ({ params, request, response }) => {
          copied.push({ assetId: params.assetId, libraryId: (await request.json()).libraryId });
          return response(201).json(shared("photo:c1"));
        }),
        http.post("/api/v1/family/babies/{babyId}/records", async ({ request, response }) => {
          added = await request.json();
          return response(201).json(familyRecord({ id: "rec_new", kind: "photos", text: "" }));
        }),
      );
      const user = userEvent.setup();
      render(<FamilyPanel userId="user:mom" onShowPhoto={vi.fn()} />);
      const side = await screen.findByRole("complementary", { name: "小米粒的资料" });
      await user.click(within(side).getByRole("button", { name: "照片视频" }));
      const composer = await screen.findByRole("dialog", { name: "记录照片视频" });
      await user.click(within(composer).getByRole("button", { name: "从相册选择" }));
      const picker = await screen.findByRole("dialog", { name: "从相册选择" });

      // A photo the channel has says so and stays unchosen.
      expect(await within(picker).findByText("已在频道中")).toBeTruthy();
      await user.click(within(picker).getByRole("checkbox", { name: "选择 photo:s1.jpg" }));
      expect(within(picker).getByRole("button", { name: "添加" })).toHaveProperty("disabled", true);
      await user.click(within(picker).getByRole("checkbox", { name: "选择 photo:s2.jpg" }));
      await user.click(within(picker).getByRole("tab", { name: "我的图库" }));
      await user.click(await within(picker).findByRole("checkbox", { name: "选择 photo:p1.jpg" }));
      await user.click(within(picker).getByRole("checkbox", { name: "选择 photo:p2.jpg" }));
      expect(within(picker).getByText("已选 3 张，其中 1 张会复制到共享图库，家人都能看到")).toBeTruthy();
      await user.click(within(picker).getByRole("button", { name: "添加 3 张" }));

      expect(screen.queryByRole("dialog", { name: "从相册选择" })).toBeNull();
      expect(within(composer).getByRole("button", { name: "移除 photo:p2.jpg" })).toBeTruthy();
      await user.click(within(composer).getByRole("button", { name: "保存" }));
      await waitFor(() => expect(added?.kind).toBe("photos"));
      // Only the photo without a shared copy is copied, into the shared library.
      expect(copied).toEqual([{ assetId: "photo:p1", libraryId: sharedLibrary.id }]);
      expect(added?.photos).toEqual(["photo:s2", "photo:c1", "photo:s3"]);
    });
  });

  it("opens the channel another window asks for and hands the request back", async () => {
    const second = familyBaby({ id: "baby_2", name: "二宝", nickname: "" });
    server.use(...familyHandlers({ overview: familyOverview({ babies: [familyBaby(), second] }) }));
    const overviewReads = vi.spyOn(familyAPI, "getFamily");
    const handled = vi.fn();
    const intent = { babyId: "baby_2" };
    render(<FamilyPanel userId="user:mom" onShowPhoto={vi.fn()} intent={intent} onIntentHandled={handled} />);
    expect(await screen.findByRole("complementary", { name: "二宝的资料" })).toBeTruthy();
    await waitFor(() => expect(handled).toHaveBeenCalledWith(intent));
    expect(screen.getByRole("button", { name: "二宝" }).getAttribute("aria-current")).toBe("page");
    expect(overviewReads).toHaveBeenCalledOnce();
  });

  it("approves a join request with the role the guardian saw", async () => {
    const approved: string[] = [];
    let changed = true;
    const overview = familyOverview({
      requests: [
        {
          accountId: "user:aunt",
          username: "aunt",
          role: "外婆",
          revision: "first",
          requestedAt: "2026-10-30T08:00:00Z",
        },
      ],
    });
    server.use(
      ...familyHandlers({ overview }),
      http.get("/api/v1/family/babies/{babyId}/wall", ({ response }) => response(200).json({ items: [] })),
      http.post("/api/v1/family/requests/{accountId}/approve", async ({ request, response }) => {
        const { revision } = await request.json();
        approved.push(revision);
        if (changed) {
          changed = false;
          overview.requests[0] = { ...overview.requests[0], role: "舅舅", revision: "second" };
          return response(409).json({ error: { code: "request_changed", message: "the role changed" } });
        }
        return response(200).json({
          accountId: "user:aunt",
          username: "aunt",
          role: "舅舅",
          guardian: false,
          joinedAt: "2026-10-30T09:00:00Z",
          active: true,
        });
      }),
    );
    render(<FamilyPanel userId="user:mom" onShowPhoto={vi.fn()} />);
    await userEvent.click(await screen.findByRole("tab", { name: "家人" }));
    await userEvent.click(await screen.findByRole("button", { name: "同意" }));
    expect(await screen.findByText("申请已变更，请核对最新申请后再同意")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "同意" }));
    await waitFor(() => expect(approved).toEqual(["first", "second"]));
  });

  it("lets a guardian save a recovery code before adding a baby", async () => {
    server.use(
      ...familyHandlers({ overview: familyOverview({ babies: [] }) }),
      http.post("/api/v1/family/recovery-code", ({ response }) => response(200).json({ code: "fixture-code" })),
    );
    render(<FamilyPanel userId="user:mom" onShowPhoto={vi.fn()} />);
    await userEvent.click(await screen.findByRole("button", { name: "家庭恢复码" }));
    await userEvent.click(await screen.findByRole("button", { name: "生成新恢复码" }));
    expect(await screen.findByText("fixture-code")).toBeTruthy();
  });

  it("recovers an empty family even when this account already has a pending application", async () => {
    const overview = familyOverview({
      recoveryRequired: true,
      babies: [],
      members: [],
      me: { status: "pending", role: "外婆", guardian: false },
    });
    const received = vi.fn();
    server.use(
      ...familyHandlers({ overview }),
      http.post("/api/v1/family/recover", async ({ request, response }) => {
        received(await request.json());
        overview.me = { status: "member", role: "外婆", guardian: true };
        overview.recoveryRequired = false;
        return response(204).empty();
      }),
    );
    render(<FamilyPanel userId="user:mom" onShowPhoto={vi.fn()} />);
    await userEvent.type(await screen.findByLabelText("家庭恢复码"), "fixture-code");
    await userEvent.click(screen.getByRole("radio", { name: "外婆" }));
    await userEvent.click(screen.getByRole("button", { name: "恢复家庭" }));
    expect(await screen.findByRole("heading", { name: "还没有宝宝" })).toBeTruthy();
    expect(received).toHaveBeenCalledWith({ code: "fixture-code", role: "外婆" });
  });

  it("asks a guardian to add the first baby", async () => {
    server.use(...familyHandlers({ overview: familyOverview({ babies: [] }) }));
    render(<FamilyPanel userId="user:mom" onShowPhoto={vi.fn()} />);
    expect(await screen.findByRole("heading", { name: "还没有宝宝" })).toBeTruthy();
  });

  it("folds the vaccine ages already done in the booklet", async () => {
    const dose = (code: string, name: string, ageLabel: string, days: number, status: "given" | "upcoming") => ({
      code,
      name,
      dose: 1,
      programme: true,
      ageLabel,
      dueDate: daysFromToday(days),
      status,
      ...(status === "given" ? { givenOn: daysFromToday(days) } : {}),
    });
    server.use(
      ...familyHandlers({
        schedule: {
          ...emptySchedule,
          doses: [
            dose("hepb", "乙肝疫苗", "出生时", -220, "given"),
            dose("bcg", "卡介苗", "出生时", -220, "given"),
            dose("polio", "脊灰疫苗", "2月龄", -160, "given"),
            dose("mmr", "麻腮风疫苗", "8月龄", 20, "upcoming"),
          ],
        },
      }),
    );
    render(<FamilyPanel userId="user:mom" onShowPhoto={vi.fn()} />);
    await userEvent.click(await screen.findByRole("tab", { name: "疫苗" }));
    const fold = await screen.findByRole("button", { name: /出生时 — 2月龄的 3 剂都已完成/ });
    expect(screen.getByText("麻腮风疫苗")).toBeTruthy();
    expect(screen.queryByText("卡介苗")).toBeNull();
    await userEvent.click(fold);
    expect(screen.getByText("卡介苗")).toBeTruthy();
    expect(screen.getAllByText("已种")).toHaveLength(3);
  });

  it("lists babies in the rail and switches channels", async () => {
    const second = familyBaby({
      id: "baby_2",
      name: "二宝",
      nickname: "",
      birthDate: "2026-10-01",
      age: { years: 0, months: 0, days: 28, totalMonths: 0 },
    });
    server.use(...familyHandlers({ overview: familyOverview({ babies: [familyBaby(), second] }) }));
    render(<FamilyPanel userId="user:mom" onShowPhoto={vi.fn()} />);
    const babies = await screen.findByRole("navigation", { name: "宝宝" });
    await userEvent.click(within(babies).getByRole("button", { name: /二宝/ }));
    expect(await screen.findByRole("heading", { name: "二宝" })).toBeTruthy();
    expect(screen.getAllByText("28 天").length).toBeGreaterThan(0);
  });
});

describe("summarize", () => {
  it("says one line per baby and one for join requests", () => {
    expect(
      summarize([
        { key: "a", kind: "vaccine", babyId: "b1", babyName: "小米粒", vaccine: "百白破疫苗", dose: 2 },
        { key: "b", kind: "vaccine", babyId: "b1", babyName: "小米粒", vaccine: "麻腮风疫苗", dose: 1 },
        { key: "c", kind: "vaccine", babyId: "b2", babyName: "二宝", vaccine: "乙肝疫苗", dose: 2 },
        { key: "d", kind: "join_request", accountId: "u", username: "uncle", role: "舅舅" },
      ]),
    ).toEqual([
      "小米粒有 2 剂疫苗可以预约接种",
      "二宝的乙肝疫苗第 2 剂快到接种时间了",
      "uncle想以“舅舅”的身份加入家庭",
    ]);
  });
});

it("omits unchanged photo references when editing the text of a record", async () => {
  const original = familyRecord({
    authorId: "user:mom",
    authorName: "mom",
    photos: [{ assetId: "visible", video: false, role: "album" }],
  });
  let patched: FamilyRecordInput | undefined;
  server.use(
    ...familyHandlers({ records: [original] }),
    http.patch("/api/v1/family/records/{recordId}", async ({ request, response }) => {
      patched = await request.json();
      return response(200).json({ ...original, text: patched.text ?? "", version: 2 });
    }),
  );
  render(<FamilyPanel userId="user:mom" onShowPhoto={vi.fn()} />);
  await userEvent.click(await screen.findByRole("button", { name: "更多操作" }));
  await userEvent.click(await screen.findByRole("menuitem", { name: "编辑" }));
  const dialog = await screen.findByRole("dialog", { name: "编辑日志" });
  const field = within(dialog).getByRole("textbox", { name: "内容" });
  await userEvent.clear(field);
  await userEvent.type(field, "修改文字");
  await userEvent.click(within(dialog).getByRole("button", { name: "保存" }));
  await waitFor(() => expect(patched?.text).toBe("修改文字"));
  expect(patched).not.toHaveProperty("photos");
  expect(patched).not.toHaveProperty("certificates");
});

it("loads older letters using the wall cursor", async () => {
  const cursors: string[] = [];
  const message = (id: string, text: string) => ({
    id,
    text,
    authorId: "user:mom",
    authorName: "mom",
    createdAt: "2026-10-28T10:00:00Z",
  });
  server.use(
    ...familyHandlers(),
    http.get("/api/v1/family/babies/{babyId}/wall", ({ request, response }) => {
      const cursor = new URL(request.url).searchParams.get("cursor") ?? "";
      cursors.push(cursor);
      return response(200).json(
        cursor
          ? { items: [message("old", "最早的一封信")] }
          : { items: [message("new", "最近的一封信")], next: "older" },
      );
    }),
  );
  render(<FamilyPanel userId="user:mom" onShowPhoto={vi.fn()} />);
  await userEvent.click(await screen.findByRole("tab", { name: "家人" }));
  expect(await screen.findByText("最近的一封信")).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: "读取更早的留言" }));
  expect(await screen.findByText("最早的一封信")).toBeTruthy();
  expect(screen.getByText("最近的一封信")).toBeTruthy();
  expect(cursors).toEqual(["", "older"]);
  expect(screen.queryByRole("button", { name: "读取更早的留言" })).toBeNull();
});
