import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http as anyRequest, HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import "../../../test/resizeObserver";
import { http, server } from "../../../test/server";
import type { PageEvent } from "../../api/client";
import { VenusFake } from "../../mocks/fake";
import { videocutHandlers } from "../../mocks/handlers";
import { messages } from "../../ui/messages";
import { VideoCutPanel } from "../../VideoCutPanel";

// 埋点 (PRD 3.6, M10-2; #877), the film page's user side, on the stand-ins:
// the page's main operations done once each, and the events the stand-in
// kept, row by row of PRD 3.6's film page rows.
const { chat } = messages;
let fake: VenusFake;
let workId: string;

beforeEach(() => {
  fake = new VenusFake();
  server.use(...videocutHandlers(fake, http));
  workId = fake.made("k", [
    { name: "a.mp4", size: 1000, modifiedAt: "2026-11-20T08:00:00Z", read: true, duration: 8 },
  ]).id;
  localStorage.clear();
  // jsdom cannot follow a download's link.
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
});

afterEach(() => vi.restoreAllMocks());

// What a dragged candidate is carried as (app/cut/drag.ts).
const TYPE = "application/x-venus-candidate";

// A drag as jsdom can carry it: the data set at dragstart, read at drop.
function dataTransfer() {
  const data = new Map<string, string>();
  return {
    get types() {
      return Array.from(data.keys());
    },
    setData: (type: string, value: string) => void data.set(type, value),
    getData: (type: string) => data.get(type) ?? "",
    effectAllowed: "none",
    dropEffect: "none",
  };
}

const revision = () => fake.timeline(workId).revision;
const button = (name: string) => screen.getByRole("button", { name });
const assistant = () => screen.getByRole("region", { name: messages.assistant });
const box = () => within(assistant()).getByRole("textbox", { name: chat.input });
const log = () => within(assistant()).getByRole("log", { name: chat.log });
const resultsIn = (group: HTMLElement) => within(group).getAllByRole("button", { name: /^结果 \d$/ });

// changes runs an operation and waits for the film to change once, and for
// the page to have the answer: then the step made can be taken back (undo,
// or redo after an undo).
async function changes(run: () => unknown, settled: string = messages.undo) {
  const before = revision();
  await run();
  await waitFor(() => expect(revision()).toBe(before + 1));
  await waitFor(() => expect(screen.getByRole("button", { name: settled })).toBeEnabled());
}

async function say(text: string) {
  await waitFor(() => expect(box()).toBeEnabled());
  await userEvent.type(box(), `${text}{Enter}`);
}

// kept is what the stand-in kept, oldest first, the heartbeats left out
// (a heartbeat test of its own is in app/cut/track.test.ts).
const kept = () =>
  [...fake.eventsOf(workId)].sort((a, b) => a.at.localeCompare(b.at)).filter((event) => event.name !== "heartbeat");
const named = (name: string) => kept().filter((event) => event.name === name);

// PRD 3.6's film page rows, and the events that answer each.
const rows: [string, (event: PageEvent) => boolean][] = [
  ["页面进入/离开", (e) => e.name === "page.enter" || e.name === "page.leave"],
  ["镜头级操作", (e) => e.name.startsWith("shot.")],
  ["搜索", (e) => e.name === "search" || e.name === "search.pick"],
  ["导出开始/完成/失败", (e) => e.name.startsWith("export.")],
];

describe("埋点 (PRD 3.6): the film page's user side", () => {
  it("keeps each of the page's main operations once, as PRD 3.6's rows ask", async () => {
    render(<VideoCutPanel poll={30} />);
    await userEvent.click(await screen.findByRole("button", { name: fake.project(workId).name }));
    await screen.findByRole("button", { name: messages.shot(1) });
    const parts = screen.getByRole("region", { name: messages.parts });
    // Shot 3 is in 主歌.
    await userEvent.click(within(parts).getByRole("button", { name: "主歌" }));
    await userEvent.click(button(messages.shot(3)));
    const panel = screen.getByRole("region", { name: messages.thisShot });

    // 替换: a candidate of 分镜.
    await waitFor(() => expect(within(panel).getAllByRole("button", { name: /^候选 \d$/ })).toHaveLength(6));
    await changes(() => userEvent.click(within(panel).getAllByRole("button", { name: /^候选 \d$/ })[0]));
    // 入点.
    await changes(() => {
      within(panel).getByRole("slider", { name: messages.inPoint }).focus();
      return userEvent.keyboard("{ArrowRight}");
    });
    // 删除.
    await changes(() => userEvent.click(within(panel).getByRole("button", { name: messages.deleteShot })));
    // 撤销, 重做.
    await changes(() => userEvent.click(button(messages.undo)), messages.redo);
    await changes(() => userEvent.click(button(messages.redo)));

    // 搜索: results, words changed with none taken (none found, results
    // again), then the second result taken into the shot selected.
    await userEvent.click(screen.getByRole("tab", { name: messages.assistant }));
    await say("找一段有鲸鱼的");
    await within(log()).findByRole("region", { name: chat.group("鲸鱼", 6) });
    await say("找没有的");
    await within(log()).findByText(chat.noneFound);
    await say("找海边");
    const group = await within(log()).findByRole("region", { name: chat.group("海边", 6) });
    await changes(() => userEvent.click(resultsIn(group)[1]));

    // 换序: 副歌 dropped onto 主歌.
    const [, verse, chorus] = within(parts).getAllByRole("button");
    const carried = dataTransfer();
    fireEvent.dragStart(chorus, { dataTransfer: carried });
    fireEvent.dragEnter(verse, { dataTransfer: carried });
    fireEvent.dragOver(verse, { dataTransfer: carried });
    await changes(() => fireEvent.drop(verse, { dataTransfer: carried }));
    // 刷新.
    await userEvent.click(button(messages.refresh));
    expect(await screen.findByText(messages.refreshed)).toBeInTheDocument();

    // 导出: one failed, one done, then one unchanged since, which downloads
    // the film there is at once (done as soon as started).
    fake.options.advanceOnRead = false;
    const exportButton = () => screen.getByRole("button", { name: new RegExp(`^${messages.export}`) });
    await userEvent.click(exportButton());
    await waitFor(() => expect(exportButton()).toHaveTextContent(messages.exporting));
    act(() => void fake.failExport(workId, "render_failed"));
    expect(await screen.findByText(new RegExp(`^${messages.exportFailed}`))).toBeInTheDocument();
    await waitFor(() => expect(exportButton()).toBeEnabled());
    await userEvent.click(exportButton());
    await waitFor(() => expect(exportButton()).toHaveTextContent(messages.exporting));
    act(() => void fake.step(workId));
    act(() => void fake.step(workId));
    await waitFor(() => expect(screen.getByRole("button", { name: messages.download })).toBeInTheDocument());
    await waitFor(() => expect(exportButton()).toBeEnabled());
    await userEvent.click(exportButton());
    await waitFor(() => expect(kept().filter((event) => event.name === "export.done")).toHaveLength(2));

    // Leaving the page sends what is left.
    await userEvent.click(button(messages.back));
    // The leave goes with what waited, but a batch sent before it may still
    // be on its way: wait for all of them, not only for the leave.
    await waitFor(() =>
      expect(kept().map((event) => event.name)).toEqual([
        "page.enter",
        "shot.replace",
        "shot.set_in_point",
        "shot.remove",
        "shot.undo",
        "shot.redo",
        "search",
        "search",
        "search",
        "shot.replace",
        "search.pick",
        "shot.reorder_parts",
        "shot.refresh",
        "export.start",
        "export.fail",
        "export.start",
        "export.done",
        "export.start",
        "export.done",
        "page.leave",
      ]),
    );
    // Every event answers one of PRD 3.6's film page rows, and every row is answered.
    for (const event of kept()) expect(rows.filter(([, answers]) => answers(event))).toHaveLength(1);
    for (const [row, answers] of rows) expect(kept().some(answers), row).toBe(true);

    // 页面进入/离开: 页面、作品 (the request's), 时间 (at).
    expect(named("page.enter")[0].data).toEqual({ page: "cut", state: "ready" });
    expect(named("page.leave")[0].data).toMatchObject({ page: "cut", seconds: expect.any(Number) });
    for (const event of kept()) expect(Number.isNaN(Date.parse(event.at))).toBe(false);

    // 镜头级操作: 类型 (the name), 卡位, 与上次操作间隔.
    const shots = kept().filter((event) => event.name.startsWith("shot."));
    for (const event of shots) expect(event.data).toMatchObject({ sinceLast: expect.any(Number) });
    for (const event of shots.filter((e) => e.name !== "shot.refresh")) {
      expect(event.data).toMatchObject({ slot: expect.any(Number) });
    }
    expect(shots[0].data).toMatchObject({ slot: 3, beat: expect.any(String) });
    expect(named("shot.reorder_parts")[0].data).toMatchObject({ from: 3, to: 2 });

    // 搜索: 查询词, 返回数, 点了第几个, 未点即改写的次数.
    const [first, none, again] = named("search");
    expect(first.data).toMatchObject({
      query: "找一段有鲸鱼的",
      keyword: "鲸鱼",
      kind: "results",
      results: 6,
      rewrites: 0,
    });
    expect(none.data).toMatchObject({ query: "找没有的", kind: "none_found", results: 0, rewrites: 1 });
    expect(again.data).toMatchObject({ query: "找海边", keyword: "海边", results: 6, rewrites: 2 });
    expect(named("search.pick")[0].data).toMatchObject({ rank: 2, results: 6, keyword: "海边", slot: 3, rewrites: 2 });

    // 导出开始/完成/失败: 耗时, 文件大小. The server counts starts in the CSV.
    const [start, failed, , done, reusedStart, reused] = kept().filter((event) => event.name.startsWith("export."));
    expect(start.data).toEqual({});
    expect(failed.data).toMatchObject({ seconds: expect.any(Number), reason: "render_failed", retries: 0 });
    expect(done.data).toMatchObject({ seconds: expect.any(Number) });
    expect(done.data).toHaveProperty("bytes", fake.project(workId).film?.size);
    expect(done.data).not.toHaveProperty("reused");
    // Unchanged since, the film there is: done at once, with its size,
    // told apart from a film rendered.
    expect(reusedStart.data).toEqual({ reused: true });
    expect(reused.data).toMatchObject({ seconds: expect.any(Number), reused: true });
    expect(reused.data).toHaveProperty("bytes", fake.project(workId).film?.size);
    for (const event of [start, done, failed, reused]) expect(event.data).not.toHaveProperty("nth");
  }, 30_000);

  it("counts a drop as a result taken only when it is a search result (review round 1)", async () => {
    render(<VideoCutPanel poll={30} />);
    await userEvent.click(await screen.findByRole("button", { name: fake.project(workId).name }));
    await screen.findByRole("button", { name: messages.shot(1) });
    await say("找一段有鲸鱼的");
    const group = await within(log()).findByRole("region", { name: chat.group("鲸鱼", 6) });

    // A result dragged onto shot 1: taken, the third.
    const carried = dataTransfer();
    fireEvent.dragStart(resultsIn(group)[2], { dataTransfer: carried });
    await changes(() => fireEvent.drop(button(messages.shot(1)), { dataTransfer: carried }));
    // A drag of a beat the results showed, but not saying it is a search
    // result (as a candidate's would be): a replace, not a result taken.
    const probe = dataTransfer();
    fireEvent.dragStart(resultsIn(group)[4], { dataTransfer: probe });
    const { beat } = JSON.parse(probe.getData(TYPE)) as { beat: string };
    const plain = dataTransfer();
    plain.setData(TYPE, JSON.stringify({ beat }));
    await changes(() => fireEvent.drop(button(messages.shot(1)), { dataTransfer: plain }));

    await userEvent.click(button(messages.back));
    // A batch sent before the leave may still be on its way.
    await waitFor(() => {
      expect(named("page.leave")).toHaveLength(1);
      expect(named("shot.replace")).toHaveLength(2);
    });
    expect(named("search.pick").map((event) => event.data)).toEqual([expect.objectContaining({ rank: 3, slot: 1 })]);
  });

  // #980 review: a search the server answered 503 is unavailable in the
  // events too, as the conversation says 搜索暂不可用.
  it("keeps a search answered 503 as unavailable", async () => {
    server.use(
      anyRequest.post(`${window.location.origin}/api/v1/videocut/projects/:projectId/assistant`, () =>
        HttpResponse.json({ error: { code: "videocut_unavailable", message: "x" } }, { status: 503 }),
      ),
    );
    render(<VideoCutPanel poll={30} />);
    await userEvent.click(await screen.findByRole("button", { name: fake.project(workId).name }));
    await screen.findByRole("button", { name: messages.shot(1) });
    await say("找一段有鲸鱼的");
    await within(log()).findByText(chat.searchUnavailable);
    await userEvent.click(button(messages.back));
    await waitFor(() => expect(named("search")).toHaveLength(1));
    expect(named("search")[0].data).toMatchObject({ query: "找一段有鲸鱼的", failed: "unavailable" });
  });

  it("keeps 刷新 only once the timeline was read again (review round 1)", async () => {
    render(<VideoCutPanel poll={30} />);
    await userEvent.click(await screen.findByRole("button", { name: fake.project(workId).name }));
    await screen.findByRole("button", { name: messages.shot(1) });
    // The timeline cannot be read: the read and its one retry fail.
    let failed = 0;
    server.use(
      anyRequest.get(`${window.location.origin}/api/v1/videocut/projects/:projectId/timeline`, () => {
        failed += 1;
        return HttpResponse.json({ error: { code: "busy", message: "busy" } }, { status: 503 });
      }),
    );
    await userEvent.click(button(messages.refresh));
    await waitFor(() => expect(failed).toBe(2), { timeout: 5_000 });
    // The refresh has given up by now.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(screen.queryByText(messages.refreshed)).toBeNull();
    await userEvent.click(button(messages.back));
    await waitFor(() => expect(named("page.leave")).toHaveLength(1));
    expect(named("shot.refresh")).toHaveLength(0);
  });

  it("keeps an export's start before its end, even when the next read finds it done (review round 1)", async () => {
    // Every read moves the export on: the read after starting may find it done.
    render(<VideoCutPanel poll={30} />);
    await userEvent.click(await screen.findByRole("button", { name: fake.project(workId).name }));
    await screen.findByRole("button", { name: messages.shot(1) });
    await userEvent.click(screen.getByRole("button", { name: new RegExp(`^${messages.export}`) }));
    // The page keeps export.done when it reads the work exported, not when the
    // stand-in's server has it so: leave only once the page told it (the
    // toast, app/shell/workAnnouncements.ts), else the page may leave before that read.
    const told = messages.exported().split(" · ")[0];
    await screen.findByText((text) => text.startsWith(told));
    await userEvent.click(button(messages.back));
    // A batch sent before the leave may still be on its way.
    await waitFor(() => {
      expect(named("page.leave")).toHaveLength(1);
      expect(
        kept()
          .filter((event) => event.name.startsWith("export."))
          .map((event) => event.name),
      ).toEqual(["export.start", "export.done"]);
    });
    const exports = kept().filter((event) => event.name.startsWith("export."));
    expect(exports[1].data).toMatchObject({ seconds: expect.any(Number) });
  });

  it("keeps no export.start when the server answers with the project as it is (交叉评审 #1088)", async () => {
    // As a key repeated after an edit is answered: no export began, so no
    // export.done or export.fail would end its start.
    server.use(
      http.post("/api/v1/videocut/projects/{projectId}/export", () => HttpResponse.json(fake.project(workId) as never)),
    );
    render(<VideoCutPanel poll={30} />);
    await userEvent.click(await screen.findByRole("button", { name: fake.project(workId).name }));
    await screen.findByRole("button", { name: messages.shot(1) });
    await userEvent.click(screen.getByRole("button", { name: new RegExp(`^${messages.export}`) }));
    await userEvent.click(button(messages.back));
    await waitFor(() => expect(named("page.leave")).toHaveLength(1));
    expect(kept().filter((event) => event.name.startsWith("export."))).toEqual([]);
  });

  // opens the work's film page with shot 1 selected and the assistant shown.
  async function openWithShot1() {
    render(<VideoCutPanel poll={30} />);
    await userEvent.click(await screen.findByRole("button", { name: fake.project(workId).name }));
    await userEvent.click(await screen.findByRole("button", { name: messages.shot(1) }));
    await userEvent.click(screen.getByRole("tab", { name: messages.assistant }));
  }

  it("takes a result as the reply that showed it, though a later reply showed it too (#877 S1)", async () => {
    await openWithShot1();
    // The stand-in finds the same beats for both sentences.
    await say("找鲸鱼");
    const whales = await within(log()).findByRole("region", { name: chat.group("鲸鱼", 6) });
    await say("找海边");
    await within(log()).findByRole("region", { name: chat.group("海边", 6) });

    // The first reply's second result clicked into shot 1, and its fourth dragged onto shot 2.
    await changes(() => userEvent.click(resultsIn(whales)[1]));
    const carried = dataTransfer();
    fireEvent.dragStart(resultsIn(whales)[3], { dataTransfer: carried });
    await changes(() => fireEvent.drop(button(messages.shot(2)), { dataTransfer: carried }));

    await userEvent.click(button(messages.back));
    await waitFor(() => {
      expect(named("page.leave")).toHaveLength(1);
      expect(named("search.pick")).toHaveLength(2);
    });
    expect(named("search.pick").map((event) => event.data)).toEqual([
      expect.objectContaining({ keyword: "鲸鱼", rank: 2, slot: 1 }),
      expect.objectContaining({ keyword: "鲸鱼", rank: 4, slot: 2 }),
    ]);
  });

  it("counts a sentence's 未点即改写 as it is sent, though a result is taken while its reply is awaited (#877 S2)", async () => {
    await openWithShot1();
    await say("找鲸鱼");
    const whales = await within(log()).findByRole("region", { name: chat.group("鲸鱼", 6) });

    // The next reply is held until a result of the first was taken.
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      anyRequest.post(
        `${window.location.origin}/api/v1/videocut/projects/:projectId/assistant`,
        async ({ params, request }) => {
          const body = (await request.json()) as { text: string; slot?: number };
          await held;
          return HttpResponse.json(fake.ask(String(params.projectId), body.text, body.slot));
        },
      ),
    );
    await say("找海边");
    await changes(() => userEvent.click(resultsIn(whales)[0]));
    release();
    await within(log()).findByRole("region", { name: chat.group("海边", 6) });

    await userEvent.click(button(messages.back));
    await waitFor(() => {
      expect(named("page.leave")).toHaveLength(1);
      expect(named("search")).toHaveLength(2);
    });
    // 找海边 was sent with none of 鲸鱼's taken: a rewrite, and the pick after it counts it.
    expect(named("search")[1].data).toMatchObject({ query: "找海边", rewrites: 1 });
    expect(named("search.pick")[0].data).toMatchObject({ keyword: "鲸鱼", rank: 1, rewrites: 1 });
  });
});
