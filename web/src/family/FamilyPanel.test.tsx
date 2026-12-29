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

// holdNext keeps the next read of the family or of the catalog waiting until
// it is given its answer.
function holdNext(path: "/api/v1/family" | "/api/v1/family/catalog") {
  const reached = vi.fn();
  let reply: (response: Response) => void = () => undefined;
  const pending = new Promise<Response>((resolve) => {
    reply = resolve;
  });
  let signal: AbortSignal | undefined;
  server.use(
    http.untyped.get(
      window.location.origin + path,
      ({ request }) => {
        signal = request.signal;
        reached();
        return pending;
      },
      { once: true },
    ),
  );
  return { reached, reply, cancelled: () => signal?.aborted };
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

  it.each(["/api/v1/family", "/api/v1/family/catalog"] as const)(
    "opens the latest channel asked for once a retry succeeds after %s failed",
    async (path) => {
      const second = familyBaby({ id: "baby_2", name: "二宝", nickname: "" });
      server.use(...familyHandlers({ overview: familyOverview({ babies: [familyBaby(), second] }) }));
      const opening = holdNext(path);
      const handled = vi.fn();
      const props = { userId: "user:mom", onShowPhoto: vi.fn(), onIntentHandled: handled };
      const latest = { babyId: second.id };
      const panel = render(<FamilyPanel {...props} intent={{ babyId: "baby_1" }} />);
      panel.rerender(<FamilyPanel {...props} intent={latest} />);
      await waitFor(() => expect(opening.reached).toHaveBeenCalledOnce());
      opening.reply(HttpResponse.error());
      const retry = await screen.findByRole("button", { name: "重试" });
      expect(handled).not.toHaveBeenCalled();

      fireEvent.click(retry);
      expect(await screen.findByRole("complementary", { name: "二宝的资料" })).toBeVisible();
      await waitFor(() => expect(handled.mock.calls).toEqual([[latest]]));
    },
  );

  it("after joining, retries only the read if the updated family could not be loaded", async () => {
    const outside = familyOverview({ me: { status: "none", guardian: false }, members: [], babies: [] });
    const joined = familyOverview();
    const writes = vi.fn();
    server.use(...familyHandlers({ overview: outside }));
    render(<FamilyPanel userId="user:mom" onShowPhoto={vi.fn()} />);
    await screen.findByRole("heading", { name: "加入家庭中心" });
    server.use(
      http.post("/api/v1/family/join", ({ response }) => {
        writes();
        return response(200).json(joined.me);
      }),
      http.get("/api/v1/family", ({ response }) => response(200).json(joined)),
    );
    const after = holdNext("/api/v1/family");
    await userEvent.click(screen.getByRole("radio", { name: "妈妈" }));
    await userEvent.click(screen.getByRole("button", { name: "申请加入" }));
    await waitFor(() => expect(after.reached).toHaveBeenCalledOnce());
    after.reply(HttpResponse.error());
    await userEvent.click(await screen.findByRole("button", { name: "重试" }));
    expect(await screen.findByRole("button", { name: "米米" })).toBeVisible();
    expect(writes).toHaveBeenCalledOnce();
  });

  it("keeps a successful join when a channel asked for before it was still being read", async () => {
    const outside = familyOverview({ me: { status: "none", guardian: false }, members: [], babies: [] });
    server.use(...familyHandlers({ overview: outside }));
    const catalogReads = vi.spyOn(familyAPI, "getCatalog");
    const handled = vi.fn();
    const props = { userId: "user:mom", onShowPhoto: vi.fn(), onIntentHandled: handled };
    const panel = render(<FamilyPanel {...props} />);
    await screen.findByRole("heading", { name: "加入家庭中心" });

    const older = holdNext("/api/v1/family");
    const intent = { babyId: "baby_1" };
    panel.rerender(<FamilyPanel {...props} intent={intent} />);
    await waitFor(() => expect(older.reached).toHaveBeenCalledOnce());
    const me = { status: "pending", role: "妈妈", guardian: false } as const;
    server.use(
      http.get("/api/v1/family", ({ response }) => response(200).json({ ...outside, me })),
      http.post("/api/v1/family/join", ({ response }) => response(200).json(me)),
    );
    await userEvent.click(screen.getByRole("radio", { name: "妈妈" }));
    await userEvent.click(screen.getByRole("button", { name: "申请加入" }));
    expect(await screen.findByText("等待家长批准")).toBeVisible();
    expect(older.cancelled()).toBe(true);
    await act(async () => older.reply(HttpResponse.json(outside)));
    await waitFor(() => expect(handled.mock.calls).toEqual([[intent]]));
    expect(screen.getByText("等待家长批准")).toBeVisible();
    expect(catalogReads).toHaveBeenCalledOnce();
  });

  it.each([true, false])(
    "shows a saved profile edit when a channel is asked for while it is read again (withdrawn: %s)",
    async (withdrawn) => {
      const old = familyBaby({ nickname: "" });
      const saved = { ...old, name: "新名字", version: 2 };
      server.use(
        ...familyHandlers({ overview: familyOverview({ babies: [old] }) }),
        http.patch("/api/v1/family/babies/{babyId}", ({ response }) => response(200).json(saved)),
      );
      const reads = vi.spyOn(familyAPI, "getFamily");
      const handled = vi.fn();
      const props = { userId: "user:mom", onShowPhoto: vi.fn(), onIntentHandled: handled };
      const panel = render(<FamilyPanel {...props} />);
      await userEvent.click(await screen.findByRole("button", { name: "编辑宝宝资料" }));
      const refresh = holdNext("/api/v1/family");
      const edit = screen.getByRole("dialog", { name: "宝宝资料" });
      fireEvent.change(within(edit).getByLabelText("姓名"), { target: { value: saved.name } });
      await userEvent.click(within(edit).getByRole("button", { name: "保存" }));
      await waitFor(() => expect(refresh.reached).toHaveBeenCalledOnce());

      const intent = { babyId: old.id };
      panel.rerender(<FamilyPanel {...props} intent={intent} />);
      if (withdrawn) panel.rerender(<FamilyPanel {...props} />);
      refresh.reply(HttpResponse.json(familyOverview({ babies: [saved] })));
      expect(await screen.findByRole("complementary", { name: "新名字的资料" })).toBeVisible();
      if (!withdrawn) await waitFor(() => expect(handled).toHaveBeenCalledExactlyOnceWith(intent));
      else expect(handled).not.toHaveBeenCalled();
      // The request joined the read after the edit, and replaced nothing.
      expect(refresh.cancelled()).toBe(false);
      expect(reads).toHaveBeenCalledTimes(2);
    },
  );

  it("reads the family again for a channel the opening read left too early to name", async () => {
    const first = familyBaby();
    const second = familyBaby({ id: "baby_2", name: "二宝", nickname: "" });
    server.use(...familyHandlers({ overview: familyOverview({ babies: [first] }) }));
    const catalog = holdNext("/api/v1/family/catalog");
    const overviewReads = vi.spyOn(familyAPI, "getFamily");
    const catalogReads = vi.spyOn(familyAPI, "getCatalog");
    const handled = vi.fn();
    const props = { userId: "user:mom", onShowPhoto: vi.fn(), onIntentHandled: handled };
    const panel = render(<FamilyPanel {...props} />);
    await act(async () => {
      await overviewReads.mock.results[0]?.value;
    });
    const fresh = familyOverview({ babies: [first, second] });
    server.use(http.get("/api/v1/family", ({ response }) => response(200).json(fresh)));
    const intent = { babyId: second.id };
    panel.rerender(<FamilyPanel {...props} intent={intent} />);
    catalog.reply(HttpResponse.json(familyCatalog));
    expect(await screen.findByRole("complementary", { name: "二宝的资料" })).toBeVisible();
    await waitFor(() => expect(handled).toHaveBeenCalledExactlyOnceWith(intent));
    expect(overviewReads).toHaveBeenCalledTimes(2);
    expect(catalogReads).toHaveBeenCalledOnce();
  });

  it("opens the board a desktop notice points at, on the channel shown or the baby it names", async () => {
    const first = familyBaby({ nickname: "" });
    const second = familyBaby({ id: "baby_2", name: "二宝", nickname: "" });
    server.use(
      ...familyHandlers({ overview: familyOverview({ babies: [first, second] }) }),
      http.get("/api/v1/family/babies/{babyId}/wall", ({ response }) => response(200).json({ items: [] })),
    );
    const handled = vi.fn();
    const props = { userId: "user:mom", onShowPhoto: vi.fn(), onIntentHandled: handled };
    const join = { board: "family" } as const;
    const panel = render(<FamilyPanel {...props} intent={join} />);
    await waitFor(() => expect(screen.getByRole("tab", { name: "家人" }).getAttribute("aria-selected")).toBe("true"));
    expect(screen.getByRole("complementary", { name: `${first.name}的资料` })).toBeVisible();
    await waitFor(() => expect(handled).toHaveBeenCalledExactlyOnceWith(join));

    const vaccines = { babyId: second.id, board: "vaccines" } as const;
    panel.rerender(<FamilyPanel {...props} intent={vaccines} />);
    expect(await screen.findByRole("complementary", { name: "二宝的资料" })).toBeVisible();
    expect(screen.getByRole("tab", { name: "疫苗" }).getAttribute("aria-selected")).toBe("true");
    await waitFor(() => expect(handled).toHaveBeenLastCalledWith(vaccines));

    // Choosing another baby opens its timeline, as it always does.
    await userEvent.click(screen.getByRole("button", { name: first.name }));
    expect(await screen.findByRole("complementary", { name: `${first.name}的资料` })).toBeVisible();
    expect(screen.getByRole("tab", { name: "时间线" }).getAttribute("aria-selected")).toBe("true");
  });

  it("keeps a new draft when an earlier quick journal finishes on another board", async () => {
    server.use(
      ...familyHandlers({ overview: familyOverview({ babies: [familyBaby()] }) }),
      http.get("/api/v1/family/babies/{babyId}/wall", ({ response }) => response(200).json({ items: [] })),
    );
    let reply!: (record: ReturnType<typeof familyRecord>) => void;
    const pending = new Promise<ReturnType<typeof familyRecord>>((resolve) => {
      reply = resolve;
    });
    const save = vi.spyOn(familyAPI, "addRecord").mockReturnValueOnce(pending);
    const props = { userId: "user:mom", onShowPhoto: vi.fn(), onIntentHandled: vi.fn() };
    const panel = render(<FamilyPanel {...props} />);
    await userEvent.type(await screen.findByRole("textbox", { name: "写日志" }), "第一篇{Control>}{Enter}{/Control}");
    expect(save).toHaveBeenCalledOnce();
    panel.rerender(<FamilyPanel {...props} intent={{ board: "family" }} />);
    await screen.findByRole("heading", { name: "留言墙" });
    await userEvent.click(within(screen.getByRole("complementary")).getByRole("button", { name: "日志" }));
    const composer = await screen.findByRole("dialog", { name: "记录日志" });
    await userEvent.type(composer.querySelector("textarea")!, "尚未提交");
    await act(async () => reply(familyRecord({ text: "第一篇" })));
    expect(await screen.findByText("日志已保存")).toBeVisible();
    expect(screen.getByRole("dialog", { name: "记录日志" })).toBe(composer);
    expect(composer.querySelector("textarea")).toHaveValue("尚未提交");
  });

  it("keeps a record being written when a desktop notice opens another board of the same channel", async () => {
    server.use(
      ...familyHandlers({ overview: familyOverview({ babies: [familyBaby()] }) }),
      http.get("/api/v1/family/babies/{babyId}/wall", ({ response }) => response(200).json({ items: [] })),
    );
    const recordReads = vi.spyOn(familyAPI, "listRecords");
    const handled = vi.fn();
    const props = { userId: "user:mom", onShowPhoto: vi.fn(), onIntentHandled: handled };
    const panel = render(<FamilyPanel {...props} />);
    const side = await screen.findByRole("complementary");
    await userEvent.click(within(side).getByRole("button", { name: "日志" }));
    const composer = await screen.findByRole("dialog", { name: "记录日志" });
    await userEvent.type(composer.querySelector("textarea")!, "第一次自己吃饭");

    const join = { board: "family" } as const;
    panel.rerender(<FamilyPanel {...props} intent={join} />);
    await waitFor(() => expect(handled).toHaveBeenCalledExactlyOnceWith(join));
    expect(screen.getByRole("dialog", { name: "记录日志" })).toBe(composer);
    expect(composer.querySelector("textarea")).toHaveValue("第一次自己吃饭");
    expect(screen.getByRole("tab", { name: "家人", hidden: true }).getAttribute("aria-selected")).toBe("true");

    // 相册 asks for the channel its photos joined: the timeline, read again.
    const reads = recordReads.mock.calls.length;
    const joined = { babyId: familyBaby().id };
    panel.rerender(<FamilyPanel {...props} intent={joined} />);
    await waitFor(() => expect(handled).toHaveBeenLastCalledWith(joined));
    expect(screen.getByRole("tab", { name: "时间线", hidden: true }).getAttribute("aria-selected")).toBe("true");
    expect(recordReads.mock.calls.length).toBe(reads + 1);
    // The same board asked for once more is read once more.
    panel.rerender(<FamilyPanel {...props} intent={{ ...joined }} />);
    await waitFor(() => expect(recordReads.mock.calls.length).toBe(reads + 2));
    expect(composer.querySelector("textarea")).toHaveValue("第一次自己吃饭");
  });

  it("opens another baby's channel only once the record being written is done with", async () => {
    const second = familyBaby({ id: "baby_2", name: "二宝", nickname: "" });
    server.use(...familyHandlers({ overview: familyOverview({ babies: [familyBaby({ nickname: "" }), second] }) }));
    const handled = vi.fn();
    const props = { userId: "user:mom", onShowPhoto: vi.fn(), onIntentHandled: handled };
    const panel = render(<FamilyPanel {...props} />);
    const side = await screen.findByRole("complementary");
    await userEvent.click(within(side).getByRole("button", { name: "日志" }));
    const composer = await screen.findByRole("dialog", { name: "记录日志" });
    await userEvent.type(composer.querySelector("textarea")!, "写到一半");

    const familyReads = vi.spyOn(familyAPI, "getFamily");
    const vaccines = { babyId: second.id, board: "vaccines" } as const;
    panel.rerender(<FamilyPanel {...props} intent={vaccines} />);
    await act(() => new Promise((settle) => setTimeout(settle, 50)));
    expect(composer).toBeInTheDocument();
    expect(composer.querySelector("textarea")).toHaveValue("写到一半");
    expect(familyReads).not.toHaveBeenCalled();
    expect(handled).not.toHaveBeenCalled();

    await userEvent.keyboard("{Escape}");
    await userEvent.click(await screen.findByRole("button", { name: "放弃" }));
    expect(await screen.findByRole("complementary", { name: "二宝的资料" })).toBeVisible();
    expect(screen.getByRole("tab", { name: "疫苗" }).getAttribute("aria-selected")).toBe("true");
    await waitFor(() => expect(handled).toHaveBeenCalledExactlyOnceWith(vaccines));
  });

  it("keeps what is typed on the boards while notices open other boards and channels", async () => {
    const first = familyBaby({ nickname: "" });
    const second = familyBaby({ id: "baby_2", name: "二宝", nickname: "" });
    server.use(
      ...familyHandlers({ overview: familyOverview({ babies: [first, second] }), records: [familyRecord()] }),
      http.get("/api/v1/family/babies/{babyId}/wall", ({ response }) => response(200).json({ items: [] })),
    );
    const props = { userId: "user:mom", onShowPhoto: vi.fn() };
    const panel = render(<FamilyPanel {...props} />);
    await userEvent.type(await screen.findByRole("textbox", { name: "写日志" }), "今天去了公园");
    await userEvent.click(await screen.findByRole("button", { name: "留言" }));
    await userEvent.type(screen.getByRole("textbox", { name: "留言" }), "笑得真");

    // A join request, whose notice opens 家人.
    panel.rerender(<FamilyPanel {...props} intent={{ board: "family" }} />);
    await waitFor(() => expect(screen.getByRole("tab", { name: "家人" }).getAttribute("aria-selected")).toBe("true"));
    const letter = await screen.findByRole("textbox", { name: "留言" });
    expect(letter).toHaveValue("");
    await userEvent.type(letter, "等你长大");
    // A vaccine that came due, of the other baby, whose boards have texts of their own.
    panel.rerender(<FamilyPanel {...props} intent={{ babyId: second.id, board: "vaccines" }} />);
    expect(await screen.findByRole("complementary", { name: "二宝的资料" })).toBeVisible();
    await userEvent.click(screen.getByRole("tab", { name: "时间线" }));
    expect(await screen.findByRole("textbox", { name: "写日志" })).toHaveValue("");

    await userEvent.click(screen.getByRole("button", { name: first.name }));
    expect(await screen.findByRole("textbox", { name: "写日志" })).toHaveValue("今天去了公园");
    expect(await screen.findByRole("textbox", { name: "留言" })).toHaveValue("笑得真");
    await userEvent.click(screen.getByRole("tab", { name: "家人" }));
    expect(await screen.findByRole("textbox", { name: "留言" })).toHaveValue("等你长大");
  });

  it("does not bring back what was sent once its board was left", async () => {
    server.use(
      ...familyHandlers({ overview: familyOverview({ babies: [familyBaby()] }) }),
      http.get("/api/v1/family/babies/{babyId}/wall", ({ response }) => response(200).json({ items: [] })),
    );
    const props = { userId: "user:mom", onShowPhoto: vi.fn() };
    render(<FamilyPanel {...props} />);
    const answers: Array<() => void> = [];
    const held = () => new Promise<void>((answer) => answers.push(answer));
    server.use(
      http.post("/api/v1/family/babies/{babyId}/records", async ({ response }) => {
        await held();
        return response(201).json(familyRecord({ id: "rec_late" }));
      }),
      http.post("/api/v1/family/babies/{babyId}/wall", async ({ response }) => {
        await held();
        return response(201).json({
          id: "note_late",
          text: "等你长大",
          authorId: "user:mom",
          authorName: "mom",
          createdAt: "2026-10-29T10:00:00Z",
        });
      }),
    );
    await userEvent.type(await screen.findByRole("textbox", { name: "写日志" }), "今天去了公园");
    await userEvent.keyboard("{Control>}{Enter}{/Control}");
    await waitFor(() => expect(answers).toHaveLength(1));
    await userEvent.click(screen.getByRole("tab", { name: "家人" }));
    await userEvent.type(await screen.findByRole("textbox", { name: "留言" }), "等你长大");
    await userEvent.click(screen.getByRole("button", { name: "留言" }));
    await waitFor(() => expect(answers).toHaveLength(2));
    await userEvent.click(screen.getByRole("tab", { name: "时间线" }));
    const line = await screen.findByRole("textbox", { name: "写日志" });
    expect(line).toHaveValue("今天去了公园");
    for (const answer of answers) answer();
    await waitFor(() => expect(line).toHaveValue(""));
    await userEvent.click(screen.getByRole("tab", { name: "家人" }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "留言" })).toHaveValue(""));
  });

  it("saves both the entry still being sent and the one written over it after coming back", async () => {
    // The server keeps what it got first under a request key.
    const saved = new Map<string, string>();
    const answers: Array<() => void> = [];
    const keep = async (key: string | undefined, text: string | undefined) => {
      if (!saved.has(key!)) saved.set(key!, text!);
      await new Promise<void>((answer) => answers.push(answer));
      return saved.get(key!)!;
    };
    server.use(
      ...familyHandlers({ overview: familyOverview({ babies: [familyBaby()] }), records: [familyRecord()] }),
      http.get("/api/v1/family/babies/{babyId}/wall", ({ response }) => response(200).json({ items: [] })),
      http.post("/api/v1/family/babies/{babyId}/records", async ({ request, response }) => {
        const input = await request.json();
        const text = await keep(input.requestKey, input.text);
        return response(201).json(familyRecord({ id: `rec_${text}`, text }));
      }),
      http.post("/api/v1/family/records/{recordId}/comments", async ({ request, response }) => {
        const input = await request.json();
        const text = await keep(input.requestKey, input.text);
        return response(201).json({
          id: `c_${text}`,
          recordId: "rec_1",
          text,
          authorId: "user:mom",
          authorName: "mom",
          createdAt: "2026-10-29T10:00:00Z",
        });
      }),
    );
    render(<FamilyPanel userId="user:mom" onShowPhoto={vi.fn()} />);
    const leaveAndReturn = async () => {
      await userEvent.click(screen.getByRole("tab", { name: "家人" }));
      await screen.findByRole("heading", { name: "留言墙" });
      await userEvent.click(screen.getByRole("tab", { name: "时间线" }));
      return screen.findByRole("textbox", { name: "写日志" });
    };
    const submit = (count: number) => waitFor(() => expect(answers).toHaveLength(count));

    await userEvent.type(await screen.findByRole("textbox", { name: "写日志" }), "去了公园{Control>}{Enter}{/Control}");
    await submit(1);
    // Sent again unchanged, it is the same entry; written on, it is another.
    await userEvent.type(await leaveAndReturn(), "{Control>}{Enter}{/Control}");
    await submit(2);
    const line = await leaveAndReturn();
    await userEvent.type(line, "，看了鸭子{Control>}{Enter}{/Control}");
    await submit(3);
    expect([...saved.values()]).toEqual(["去了公园", "去了公园，看了鸭子"]);
    answers[0]();
    answers[1]();
    await act(() => new Promise((settle) => setTimeout(settle, 50)));
    expect(line).toHaveValue("去了公园，看了鸭子");
    answers[2]();
    await waitFor(() => expect(line).toHaveValue(""));

    // A comment follows the same rule.
    saved.clear();
    answers.length = 0;
    await userEvent.click(await screen.findByRole("button", { name: "留言" }));
    await userEvent.type(screen.getByRole("textbox", { name: "留言" }), "真好{Enter}");
    await submit(1);
    await leaveAndReturn();
    await userEvent.type(await screen.findByRole("textbox", { name: "留言" }), "{Enter}");
    await submit(2);
    expect([...saved.values()]).toEqual(["真好"]);
    for (const answer of answers) answer();
    await waitFor(() => expect(screen.getByRole("textbox", { name: "留言" })).toHaveValue(""));
  });

  it("keeps the vaccine plan being changed when a notice opens another board or channel", async () => {
    let planned: string[] | undefined;
    const second = familyBaby({ id: "baby_2", name: "二宝", nickname: "" });
    server.use(
      ...familyHandlers({ overview: familyOverview({ babies: [familyBaby(), second] }) }),
      http.get("/api/v1/family/babies/{babyId}/wall", ({ response }) => response(200).json({ items: [] })),
      http.put("/api/v1/family/babies/{babyId}/vaccine-plan", async ({ request, response }) => {
        planned = (await request.json()).codes;
        return response(200).json(emptySchedule);
      }),
    );
    const props = { userId: "user:mom", onShowPhoto: vi.fn() };
    const panel = render(<FamilyPanel {...props} intent={{ board: "vaccines" }} />);
    await userEvent.click(await screen.findByRole("button", { name: "自费疫苗" }));
    const plan = await screen.findByRole("dialog", { name: "自费疫苗计划" });
    const [choice] = within(plan).getAllByRole("checkbox");
    await userEvent.click(choice);

    panel.rerender(<FamilyPanel {...props} intent={{ board: "family" }} />);
    await waitFor(() =>
      expect(screen.getByRole("tab", { name: "家人", hidden: true }).getAttribute("aria-selected")).toBe("true"),
    );
    panel.rerender(<FamilyPanel {...props} intent={{ babyId: second.id }} />);
    await act(() => new Promise((settle) => setTimeout(settle, 50)));
    expect(screen.getByRole("dialog", { name: "自费疫苗计划" })).toBe(plan);
    expect(choice).toBeChecked();
    await userEvent.click(within(plan).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(planned).toHaveLength(1));
    expect(await screen.findByRole("complementary", { name: "二宝的资料" })).toBeVisible();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("falls back to a remaining channel when the one asked for was just deleted", async () => {
    const gone = familyBaby({ nickname: "" });
    const kept = familyBaby({ id: "baby_2", name: "二宝", nickname: "" });
    server.use(
      ...familyHandlers({ overview: familyOverview({ babies: [gone, kept] }) }),
      http.delete("/api/v1/family/babies/{babyId}", ({ response }) => response(204).empty()),
    );
    const handled = vi.fn();
    const props = { userId: "user:mom", onShowPhoto: vi.fn(), onIntentHandled: handled };
    const panel = render(<FamilyPanel {...props} />);
    await userEvent.click(await screen.findByRole("button", { name: "编辑宝宝资料" }));
    const refresh = holdNext("/api/v1/family");
    await userEvent.click(screen.getByRole("button", { name: "删除频道" }));
    const confirmation = await screen.findByRole("dialog", { name: `删除${gone.name}的频道` });
    fireEvent.change(within(confirmation).getByRole("textbox"), { target: { value: gone.name } });
    await userEvent.click(within(confirmation).getByRole("button", { name: "删除" }));
    await waitFor(() => expect(refresh.reached).toHaveBeenCalledOnce());
    const left = familyOverview({ babies: [kept] });
    server.use(http.get("/api/v1/family", ({ response }) => response(200).json(left)));
    const intent = { babyId: gone.id };
    panel.rerender(<FamilyPanel {...props} intent={intent} />);
    refresh.reply(HttpResponse.json(left));

    expect(await screen.findByRole("complementary", { name: "二宝的资料" })).toBeVisible();
    const rail = screen.getByRole("navigation", { name: "宝宝" });
    expect(within(rail).getByRole("button", { name: "二宝" })).toHaveAttribute("aria-current", "page");
    await waitFor(() => expect(handled).toHaveBeenCalledExactlyOnceWith(intent));
  });

  it("does not acknowledge an unknown channel on a failed refresh", async () => {
    const second = familyBaby({ id: "baby_2", name: "二宝", nickname: "" });
    const props = { userId: "user:mom", onShowPhoto: vi.fn(), onIntentHandled: vi.fn() };
    server.use(...familyHandlers());
    const panel = render(<FamilyPanel {...props} />);
    await screen.findByRole("complementary", { name: "小米粒的资料" });
    const fresh = familyOverview({ babies: [familyBaby(), second] });
    server.use(http.get("/api/v1/family", ({ response }) => response(200).json(fresh)));
    const refresh = holdNext("/api/v1/family");
    const intent = { babyId: second.id };
    panel.rerender(<FamilyPanel {...props} intent={intent} />);
    await waitFor(() => expect(refresh.reached).toHaveBeenCalledOnce());
    refresh.reply(HttpResponse.error());
    const retry = await screen.findByRole("button", { name: "重试" });
    expect(props.onIntentHandled).not.toHaveBeenCalled();
    await userEvent.click(retry);
    expect(await screen.findByRole("complementary", { name: "二宝的资料" })).toBeVisible();
    await waitFor(() => expect(props.onIntentHandled).toHaveBeenCalledExactlyOnceWith(intent));
  });

  it("shows a channel it already knows when the family cannot be read again", async () => {
    const second = familyBaby({ id: "baby_2", name: "二宝", nickname: "" });
    server.use(...familyHandlers({ overview: familyOverview({ babies: [familyBaby(), second] }) }));
    const handled = vi.fn();
    const props = { userId: "user:mom", onShowPhoto: vi.fn(), onIntentHandled: handled };
    const panel = render(<FamilyPanel {...props} />);
    await screen.findByRole("complementary", { name: "小米粒的资料" });
    server.use(http.untyped.get(window.location.origin + "/api/v1/family", () => HttpResponse.error()));
    const intent = { babyId: second.id };
    panel.rerender(<FamilyPanel {...props} intent={intent} />);
    expect(await screen.findByRole("complementary", { name: "二宝的资料" })).toBeVisible();
    await waitFor(() => expect(handled).toHaveBeenCalledExactlyOnceWith(intent));
  });

  it("keeps a channel on show when a baby was added but the family cannot be read again", async () => {
    const added = familyBaby({ id: "baby_2", name: "二宝", nickname: "" });
    server.use(
      ...familyHandlers(),
      http.post("/api/v1/family/babies", ({ response }) => response(201).json(added)),
    );
    const reads = vi.spyOn(familyAPI, "getFamily");
    render(<FamilyPanel userId="user:mom" onShowPhoto={vi.fn()} />);
    await userEvent.click(await screen.findByRole("button", { name: "添加宝宝" }));
    const refresh = holdNext("/api/v1/family");
    const dialog = within(await screen.findByRole("dialog", { name: "添加宝宝" }));
    fireEvent.change(dialog.getByLabelText("姓名"), { target: { value: added.name } });
    await userEvent.click(dialog.getByRole("radio", { name: "女孩" }));
    fireEvent.change(dialog.getByLabelText("出生日"), { target: { value: added.birthDate } });
    await userEvent.click(dialog.getByRole("button", { name: "添加" }));
    await waitFor(() => expect(refresh.reached).toHaveBeenCalledOnce());
    await act(async () => {
      refresh.reply(HttpResponse.error());
      await reads.mock.results[1]?.value.catch(() => undefined);
    });
    expect(screen.getByRole("complementary", { name: "小米粒的资料" })).toBeVisible();
    expect(screen.queryByRole("heading", { name: "还没有宝宝" })).toBeNull();
    expect(await screen.findByRole("button", { name: "重试读取" })).toBeVisible();
  });

  it("does not finish a pending open after closing the window", async () => {
    server.use(...familyHandlers());
    const opening = holdNext("/api/v1/family/catalog");
    const handled = vi.fn();
    const panel = render(
      <FamilyPanel userId="user:mom" onShowPhoto={vi.fn()} intent={{ babyId: "baby_1" }} onIntentHandled={handled} />,
    );
    await waitFor(() => expect(opening.reached).toHaveBeenCalledOnce());
    panel.unmount();
    expect(opening.cancelled()).toBe(true);
    server.use(...familyHandlers({ overview: familyOverview({ babies: [] }) }));
    render(<FamilyPanel userId="user:mom" onShowPhoto={vi.fn()} />);
    expect(await screen.findByRole("heading", { name: "还没有宝宝" })).toBeVisible();
    await act(async () => opening.reply(HttpResponse.json(familyCatalog)));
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

  it("shows the family once a guardian approves, while the window stays open", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const waiting = familyOverview({
        me: { status: "pending", role: "妈妈", guardian: false },
        members: [],
        babies: [],
      });
      server.use(...familyHandlers({ overview: waiting }));
      render(<FamilyPanel userId="user:mom" onShowPhoto={vi.fn()} />);
      expect(await screen.findByText("等待家长批准")).toBeTruthy();

      server.use(http.get("/api/v1/family", ({ response }) => response(200).json(familyOverview())));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(await screen.findByRole("tab", { name: "时间线" })).toBeTruthy();
      expect(screen.queryByText("等待家长批准")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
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

  it("clears the line at the top once the dialog it continued in saved the entry", async () => {
    let added: FamilyRecordInput | undefined;
    const before = familyRecord();
    const written = familyRecord({ id: "rec_more", text: "带了照片的日志", authorId: "user:mom", authorName: "mom" });
    server.use(
      ...familyHandlers({ records: [before] }),
      http.post("/api/v1/family/babies/{babyId}/records", async ({ request, response }) => {
        added = await request.json();
        return response(201).json(written);
      }),
    );
    render(<FamilyPanel userId="user:mom" onShowPhoto={vi.fn()} />);
    const line = await screen.findByRole("textbox", { name: "写日志" });
    await userEvent.type(line, "带了照片的日志");

    // Giving up on the photos leaves what was written.
    await userEvent.click(screen.getByRole("button", { name: "加照片" }));
    let dialog = await screen.findByRole("dialog", { name: "记录日志" });
    await userEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(line).toHaveValue("带了照片的日志");

    await userEvent.click(screen.getByRole("button", { name: "加照片" }));
    dialog = await screen.findByRole("dialog", { name: "记录日志" });
    server.use(
      http.get("/api/v1/family/babies/{babyId}/records", ({ response }) =>
        response(200).json({ records: [written, before] }),
      ),
    );
    await userEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(added?.text).toBe("带了照片的日志"));
    expect(await screen.findByText("带了照片的日志", { selector: "blockquote" })).toBeTruthy();
    expect(line).toHaveValue("");
  });

  it("takes the height typed right after the measurement dialog opens", async () => {
    server.use(...familyHandlers());
    render(<FamilyPanel userId="user:mom" onShowPhoto={vi.fn()} />);
    await userEvent.click(await screen.findByRole("button", { name: "身高体重" }));
    const dialog = await screen.findByRole("dialog", { name: "记录身高体重" });
    await userEvent.keyboard("71.5");
    expect(within(dialog).getByRole("spinbutton", { name: "身长 / 身高（cm）" })).toHaveValue(71.5);
  });

  it("asks before a journal that was not saved is given up", async () => {
    server.use(...familyHandlers({ records: [familyRecord()] }));
    render(<FamilyPanel userId="user:mom" onShowPhoto={vi.fn()} />);
    const composer = async () => {
      await userEvent.click(await screen.findByRole("button", { name: "日志" }));
      return screen.findByRole("dialog", { name: "记录日志" });
    };
    let dialog = await composer();
    await userEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    dialog = await composer();
    const text = within(dialog).getByRole("textbox", { name: "内容" });
    await userEvent.type(text, "写了一大段");
    await userEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    await userEvent.click(await screen.findByRole("button", { name: "继续编辑" }));
    expect(text).toHaveValue("写了一大段");

    // Photos chosen are lost with the dialog too.
    await userEvent.clear(text);
    const photo = new File(["x"], "公园.jpg", { type: "image/jpeg" });
    fireEvent.drop(within(dialog).getByRole("button", { name: "选择或拖入文件" }), {
      dataTransfer: { files: [photo], types: ["Files"] },
    });
    await userEvent.click(within(dialog).getByRole("button", { name: "关闭" }));
    await userEvent.click(await screen.findByRole("button", { name: "放弃" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("asks before a new baby that was not added is given up", async () => {
    server.use(...familyHandlers());
    render(<FamilyPanel userId="user:mom" onShowPhoto={vi.fn()} />);
    await userEvent.click(await screen.findByRole("button", { name: "添加宝宝" }));
    const dialog = await screen.findByRole("dialog", { name: "添加宝宝" });
    await userEvent.type(within(dialog).getByRole("textbox", { name: "姓名" }), "李豆豆");
    await userEvent.keyboard("{Escape}");
    expect(await screen.findByRole("alertdialog", { name: "放弃未保存的内容？" })).toBeTruthy();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(within(dialog).getByRole("textbox", { name: "姓名" })).toHaveValue("李豆豆");
  });

  it("keeps every photo chosen after the first, though the picker empties its list", async () => {
    server.use(...familyHandlers());
    render(<FamilyPanel userId="user:mom" onShowPhoto={vi.fn()} />);
    await userEvent.click(await screen.findByRole("button", { name: "日志" }));
    const dialog = await screen.findByRole("dialog", { name: "记录日志" });
    await userEvent.type(within(dialog).getByRole("textbox", { name: "内容" }), "公园");
    const picker = dialog.querySelector<HTMLInputElement>("input[type=file]")!;
    // Browsers clear the same FileList when the input's value is emptied;
    // jsdom and user-event leave the one they handed out as it was.
    const choose = (name: string) => {
      const list = [new File(["clip"], name, { type: "video/mp4" })];
      Object.defineProperty(picker, "files", { configurable: true, get: () => list });
      Object.defineProperty(picker, "value", {
        configurable: true,
        get: () => "",
        set: () => {
          list.length = 0;
        },
      });
      fireEvent.change(picker);
    };
    choose("滑梯.mp4");
    choose("秋千.mp4");
    expect(await within(dialog).findByText("滑梯.mp4")).toBeTruthy();
    expect(within(dialog).getByText("秋千.mp4")).toBeTruthy();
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

  it("leaves out the dropped files a record has no room for, and says so", async () => {
    server.use(...familyHandlers());
    render(<FamilyPanel userId="user:mom" onShowPhoto={vi.fn()} />);
    const clips = Array.from({ length: 201 }, (_, i) => new File(["clip"], `clip${i}.mp4`, { type: "video/mp4" }));
    const drop = (target: Element, files: File[]) =>
      fireEvent.drop(target, { dataTransfer: { files, types: ["Files"] } });
    drop((await screen.findByRole("complementary", { name: "小米粒的资料" })).parentElement!, clips);
    const dialog = await screen.findByRole("dialog", { name: "记录照片视频" });
    expect(within(dialog).getAllByText(/^clip/)).toHaveLength(200);
    expect(within(dialog).getByText("最多放 200 张，超出的 1 张没有加入")).toBeTruthy();

    // A file taken off makes room for one.
    fireEvent.click(within(dialog).getByRole("button", { name: "移除 clip0.mp4" }));
    drop(within(dialog).getByRole("button", { name: "添加文件" }), clips.slice(0, 2));
    expect(within(dialog).getAllByText(/^clip/)).toHaveLength(200);
    expect(within(dialog).getByText("最多放 200 张，超出的 1 张没有加入")).toBeTruthy();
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
    const recordReads = vi.spyOn(familyAPI, "listRecords");
    const handled = vi.fn();
    const intent = { babyId: "baby_2" };
    render(<FamilyPanel userId="user:mom" onShowPhoto={vi.fn()} intent={intent} onIntentHandled={handled} />);
    expect(await screen.findByRole("complementary", { name: "二宝的资料" })).toBeTruthy();
    await waitFor(() => expect(handled).toHaveBeenCalledWith(intent));
    expect(screen.getByRole("button", { name: "二宝" }).getAttribute("aria-current")).toBe("page");
    expect(overviewReads).toHaveBeenCalledOnce();
    // The first channel was not opened on the way.
    expect(recordReads.mock.calls.map(([babyId]) => babyId)).toEqual(["baby_2"]);
  });

  it.each([true, false])("approves the request the guardian saw (baby channel: %s)", async (hasBaby) => {
    const approved: string[] = [];
    let changed = true;
    const overview = familyOverview({
      babies: hasBaby ? [familyBaby()] : [],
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
    render(<FamilyPanel userId="user:mom" onShowPhoto={vi.fn()} intent={{ board: "family" }} />);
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

  it.each([
    ["2026-10-01", "距满月还有 20 天"],
    ["2025-11-01", "距周岁还有 20 天"],
    ["2024-11-01", "距 2 岁生日还有 20 天"],
  ])("counts down to the next big day of a baby born on %s", async (birthDate, said) => {
    server.use(...familyHandlers({ overview: familyOverview({ babies: [familyBaby({ birthDate })] }) }));
    render(<FamilyPanel userId="user:mom" onShowPhoto={vi.fn()} />);
    const side = await screen.findByRole("complementary", { name: "小米粒的资料" });
    expect(side.textContent).toContain(said);
    // A window too narrow for the side panel says the same above the boards;
    // jsdom has no container queries, so the line stays hidden here.
    expect(screen.getByText(`7 个月 14 天 · ${said}`)).not.toBeVisible();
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
