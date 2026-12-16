import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { delay, HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import "../../../test/resizeObserver";
import { http, server } from "../../../test/server";
import { ASSISTANT_TIMEOUT } from "../../app/features";
import { FAKE_TAG, VenusFake } from "../../mocks/fake";
import { videocutHandlers } from "../../mocks/handlers";
import { messages } from "../../ui/messages";
import { VideoCutPanel } from "../../VideoCutPanel";
import { namedShot } from "./Assistant";

// The assistant (M8) on the stand-ins: the spec's three scenarios (选中镜头后
// 搜索并替换, 说不支持的话, 点踩并提交原因), and the rest of M8-1, M8-2, M8-5
// and M8-7: one sentence at a time, the timeout, searching that does not
// work, the shot asked about, dragging a result onto a shot card.
const { chat } = messages;
let fake: VenusFake;
let workId: string;

beforeEach(() => {
  fake = new VenusFake();
  server.use(...videocutHandlers(fake, http));
  workId = fake.made("k", [
    { name: "a.mp4", size: 1000, modifiedAt: "2026-11-20T08:00:00Z", read: true, duration: 8 },
  ]).id;
});

afterEach(() => vi.useRealTimers());

async function openFilm(name = fake.project(workId).name) {
  render(<VideoCutPanel poll={30} />);
  await userEvent.click(await screen.findByRole("button", { name }));
  await screen.findByRole("button", { name: messages.shot(1) });
}

const assistant = () => screen.getByRole("region", { name: messages.assistant });
const box = () => within(assistant()).getByRole("textbox", { name: chat.input });
const log = () => within(assistant()).getByRole("log", { name: chat.log });
const resultsIn = (group: HTMLElement) => within(group).getAllByRole("button", { name: /^结果 \d$/ });
const showPart = (label: string) =>
  userEvent.click(within(screen.getByRole("region", { name: "段落" })).getByRole("button", { name: label }));

async function say(text: string) {
  await userEvent.type(box(), `${text}{Enter}`);
}

// selectShot selects a shot on the track, then turns back to 助手.
async function selectShot(slot: number) {
  const part = fake.timeline(workId).parts.find((p) => p.slots.some((s) => s.slot === slot));
  if (part) await showPart(part.label);
  await userEvent.click(screen.getByRole("button", { name: messages.shot(slot) }));
  await userEvent.click(screen.getByRole("tab", { name: messages.assistant }));
}

// holdReply keeps 助手's replies back until the function it returns is called.
function holdReply(): () => void {
  let answer: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    answer = resolve;
  });
  server.use(
    http.post("/api/v1/videocut/projects/{projectId}/assistant", async ({ params, request, response }) => {
      const body = await request.json();
      await held;
      return response(200).json(fake.ask(params.projectId, body.text, body.slot));
    }),
  );
  return answer;
}

// sentRequests records the bodies sent to a path ending so, from here on.
function sentRequests(ending: string) {
  const bodies: unknown[] = [];
  server.events.on("request:start", ({ request }) => {
    if (request.method === "POST" && new URL(request.url).pathname.endsWith(ending)) {
      void request
        .clone()
        .json()
        .then((body) => bodies.push(body));
    }
  });
  return bodies;
}

describe("AI 助手 (M8-1)", () => {
  it("greets with the project's tag, and has no 赞踩 on the greeting", async () => {
    await openFilm();
    expect(within(assistant()).getByRole("heading", { name: chat.title })).toBeInTheDocument();
    expect(within(log()).getByText(chat.greeting(FAKE_TAG))).toBeInTheDocument();
    expect(within(log()).queryByRole("button", { name: chat.up })).toBeNull();
    expect(box()).toHaveAttribute("placeholder", chat.placeholder);
    expect(within(assistant()).queryByText(/针对第/)).toBeNull();
  });

  it("selected, searches and replaces that shot, which undoes with Ctrl+Z (选中镜头后搜索并替换)", async () => {
    const edits = sentRequests("/timeline/edits");
    await openFilm();
    await selectShot(3);
    expect(within(assistant()).getByText(chat.target(3))).toBeInTheDocument();
    const before = fake.timeline(workId).shots.find((s) => s.slot === 3);

    await say("找一段有鲸鱼的");
    // One at a time: the box is closed until the reply.
    const group = await within(log()).findByRole("region", { name: chat.group("鲸鱼", 6) });
    expect(within(group).getByText(chat.clickToReplace(3))).toBeInTheDocument();
    expect(resultsIn(group)).toHaveLength(6);
    await waitFor(() => expect(box()).toBeEnabled());

    await userEvent.click(resultsIn(group)[0]);
    expect(await screen.findByText(messages.done.replace(3))).toBeInTheDocument();
    const after = fake.timeline(workId).shots.find((s) => s.slot === 3);
    expect(after?.beat).not.toBe(before?.beat);
    expect(after?.anchor).toBe(true);
    // Taken around the frame the search hit.
    expect(edits[0]).toMatchObject({ edit: { kind: "replace", slot: 3, at: expect.any(Number) } });
    // Played again from the shot replaced; 针对第 3 镜 all along.
    expect(screen.getByRole("status", { name: "播放头" })).toHaveTextContent("0:04.0");
    expect(within(assistant()).getByText(chat.target(3))).toBeInTheDocument();

    await waitFor(() => expect(screen.getByRole("button", { name: messages.undo })).toBeEnabled());
    await userEvent.click(log());
    await userEvent.keyboard("{Control>}z{/Control}");
    expect(await screen.findByText(messages.undone)).toBeInTheDocument();
    expect(fake.timeline(workId).shots.find((s) => s.slot === 3)?.beat).toBe(before?.beat);
  });

  it("keeps the box closed, 处理中…, while the reply is awaited, and says no 搜索中… (the prototype's)", async () => {
    const answer = holdReply();
    await openFilm();
    await say("找一段有海的");
    await waitFor(() => expect(box()).toBeDisabled());
    expect(box()).toHaveAttribute("placeholder", chat.waitingPlaceholder);
    expect(within(assistant()).getByRole("button", { name: chat.send })).toBeDisabled();
    expect(within(log()).queryByText("搜索中…")).toBeNull();
    answer();
    expect(await within(log()).findByRole("region", { name: chat.group("海", 6) })).toBeInTheDocument();
    await waitFor(() => expect(box()).toBeEnabled());
    // The box had the focus: it has it again.
    expect(box()).toHaveFocus();
  });

  it("says each kind of sentence it does not do, and changes nothing (说不支持的话)", async () => {
    await openFilm();
    await selectShot(2);
    const revision = fake.timeline(workId).revision;
    const said = ["加个字幕", "换首歌", "删掉这个镜头", "今天天气怎么样"];
    const replies = [chat.notInFirst("字幕"), chat.unsupported.overall(), chat.guide.delete, chat.fallback(FAKE_TAG)];
    for (const [i, text] of said.entries()) {
      await say(text);
      expect(await within(log()).findByText(replies[i])).toBeInTheDocument();
      await waitFor(() => expect(box()).toBeEnabled());
    }
    // The replies, word for word, in order, each with its 赞踩 and no other button.
    const lines = within(log()).getAllByRole("article");
    expect(lines.map((line) => line.querySelector("p")?.textContent)).toEqual(replies);
    for (const line of lines) {
      expect(
        within(line)
          .getAllByRole("button")
          .map((b) => b.getAttribute("aria-label")),
      ).toEqual([chat.up, chat.down]);
    }
    expect(fake.timeline(workId).revision).toBe(revision);
    expect(screen.getByRole("button", { name: messages.shot(2) })).toHaveAttribute("aria-pressed", "true");
    expect(within(assistant()).getByText(chat.target(2))).toBeInTheDocument();
  });

  it("writes the other fixed sentences from the reply's kind and category", async () => {
    await openFilm();
    const cases: [string, string][] = [
      ["加个滤镜", chat.notInFirst("滤镜")],
      ["把3、4合并", chat.unsupported.merge()],
      ["想要更稳一点", chat.unsupported.quality(FAKE_TAG)],
      ["调整入点", chat.guide.in_point],
      ["换顺序", chat.guide.reorder],
      ["撤销", chat.guide.undo],
      ["添加素材", chat.guide.add_footage],
      ["找没有的东西", chat.noneFound],
      // Questions about a shot or the project it does not answer (M8-5): one sentence, no second.
      ["这是在哪拍的", "初版不支持地点。"],
      ["这个人是谁", "初版不支持人物身份。"],
      ["一共多少段", "初版不支持整个作品的统计。"],
    ];
    for (const [text, reply] of cases) {
      await say(text);
      expect(await within(log()).findByText(reply)).toBeInTheDocument();
      await waitFor(() => expect(box()).toBeEnabled());
    }
  });

  it("answers about the shot under the playhead when none is selected (M8-5)", async () => {
    const asked = sentRequests("/assistant");
    await openFilm();
    await say("这段是哪天拍的");
    const reply = await within(log()).findByText(/^第 1 镜：/);
    expect(reply).toHaveTextContent(
      /^第 1 镜：11 月 20 日 \d\d:32 拍，源素材 12 秒，1080p 横屏，画面是海边沙滩上的两个人$/,
    );
    // Each sentence names this opening of the page (决策 9).
    expect(asked[0]).toEqual({
      text: "这段是哪天拍的",
      slot: 1,
      conversationId: expect.stringMatching(/^[A-Za-z0-9_-]{16,64}$/),
    });
  });

  // #952 c: 第 3 个镜头 was answered of the selected shot 1.
  it("asks about the shot the sentence names, over the selected one", async () => {
    const asked = sentRequests("/assistant");
    await openFilm();
    await selectShot(1);
    await say("第 3 个镜头是哪天拍的");
    expect(await within(log()).findByText(/^第 3 镜：/)).toBeInTheDocument();
    expect(asked[0]).toMatchObject({ slot: 3 });
    await waitFor(() => expect(box()).toBeEnabled());
    // Past the film's shots it is the selected one.
    await say("第九十九镜拍的什么");
    await waitFor(() => expect(asked[1]).toMatchObject({ slot: 1 }));
  });

  it.each([
    ["第 3 镜", 3],
    ["第三个镜头", 3],
    ["第十二镜", 12],
    ["第二十镜头", 20],
    ["第两个镜头", 2],
    ["第 0 镜", undefined],
    ["第 21 镜", undefined],
    ["这段是哪天拍的", undefined],
  ])("reads %s as shot %s of 20", (text, slot) => {
    expect(namedShot(text, 20)).toBe(slot);
  });

  it("gives a square video's resolution without 横 or 竖", async () => {
    server.use(
      http.post("/api/v1/videocut/projects/{projectId}/assistant", ({ response }) =>
        response(200).json({
          id: "r1",
          kind: "answer",
          answer: { slot: 3, sourceDuration: 12, width: 1080, height: 1080, description: "海边" },
        }),
      ),
    );
    await openFilm();
    await say("这段拍的什么");
    expect(await within(log()).findByText("第 3 镜：源素材 12 秒，1080p，画面是海边")).toBeInTheDocument();
  });

  it("answers only the date and the length without a description", async () => {
    server.use(
      http.post("/api/v1/videocut/projects/{projectId}/assistant", ({ response }) =>
        response(200).json({
          id: "r1",
          kind: "answer",
          answer: { slot: 4, takenAt: "2026-11-20T06:32:00Z", sourceDuration: 7.6, width: 1080, height: 1920 },
        }),
      ),
    );
    await openFilm();
    await say("这段是哪天拍的");
    expect(await within(log()).findByText(/^第 4 镜：11 月 20 日 \d\d:32 拍，源素材 8 秒$/)).toBeInTheDocument();
  });

  it("keeps the tenths of a video under a second, and is not understood with no fact at all", async () => {
    const answers = [{ slot: 2, sourceDuration: 0.4 }, { slot: 3 }];
    server.use(
      http.post("/api/v1/videocut/projects/{projectId}/assistant", ({ response }) => {
        const answer = answers.shift() ?? { slot: 1 };
        return response(200).json({ id: `r${answers.length}`, kind: "answer", answer });
      }),
    );
    await openFilm();
    await say("这段多长");
    expect(await within(log()).findByText("第 2 镜：源素材 0.4 秒")).toBeInTheDocument();
    await waitFor(() => expect(box()).toBeEnabled());
    await say("这段多长");
    expect(await within(log()).findByText(chat.fallback(FAKE_TAG))).toBeInTheDocument();
  });

  it("leaves the focus where the member put it while the reply was awaited", async () => {
    const answer = holdReply();
    await openFilm();
    await say("加个字幕");
    const play = screen.getByRole("button", { name: messages.play });
    play.focus();
    answer();
    expect(await within(log()).findByText(chat.notInFirst("字幕"))).toBeInTheDocument();
    await waitFor(() => expect(box()).toBeEnabled());
    expect(play).toHaveFocus();
  });

  it("keeps the box open while searching does not work: searches say so, questions are answered", async () => {
    fake.setSearch(false);
    await openFilm();
    await say("找一段有海的");
    expect(await within(log()).findByText(chat.searchUnavailable)).toBeInTheDocument();
    await waitFor(() => expect(box()).toBeEnabled());
    await say("这段是哪天拍的");
    expect(await within(log()).findByText(/^第 1 镜：/)).toBeInTheDocument();
  });

  it("gives up a reply after 30 seconds, says 搜索超时, and opens the box", async () => {
    let aborted = false;
    server.use(
      http.post("/api/v1/videocut/projects/{projectId}/assistant", async ({ request, response }) => {
        request.signal.addEventListener("abort", () => {
          aborted = true;
        });
        await delay("infinite");
        return response(200).json({ id: "never", kind: "fallback" });
      }),
    );
    await openFilm();
    // The page's clock is the test's from the sentence on.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await say("找一段有海的");
    await waitFor(() => expect(box()).toBeDisabled());
    act(() => {
      vi.advanceTimersByTime(ASSISTANT_TIMEOUT - 1_000);
    });
    expect(box()).toBeDisabled();
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(await within(log()).findByText(chat.timeout)).toBeInTheDocument();
    await waitFor(() => expect(box()).toBeEnabled());
    expect(aborted).toBe(true);
    // Why no reply came is not a reply: nothing to rate.
    expect(within(log()).queryByRole("button", { name: chat.up })).toBeNull();
  });

  // #952 P2-2: the assistant's model out of reach (503 assistant_unavailable)
  // said 这次没查到; it is 搜索暂不可用, as VideoCut out of reach is.
  it.each(["assistant_unavailable", "videocut_unavailable"])(
    "says 搜索暂不可用 when the server answers 503 %s",
    async (code) => {
      server.use(
        http.post("/api/v1/videocut/projects/{projectId}/assistant", ({ response }) =>
          response(503).json({ error: { code, message: "x" } }),
        ),
      );
      await openFilm();
      await say("找一段有海的");
      expect(await within(log()).findByText(chat.searchUnavailable)).toBeInTheDocument();
      expect(within(log()).queryByText(chat.failed)).toBeNull();
      await waitFor(() => expect(box()).toBeEnabled());
    },
  );

  it("says 这次没查到 when the request fails otherwise", async () => {
    // The network fails: not an answer of the server's.
    server.use(http.post("/api/v1/videocut/projects/{projectId}/assistant", () => HttpResponse.error()));
    await openFilm();
    await say("找一段有海的");
    expect(await within(log()).findByText(chat.failed)).toBeInTheDocument();
    await waitFor(() => expect(box()).toBeEnabled());
  });

  it("cuts a sentence past 500 characters, saying nothing", async () => {
    const asked = sentRequests("/assistant");
    await openFilm();
    const long = "找".repeat(520);
    fireEvent.change(box(), { target: { value: long } });
    await userEvent.type(box(), "{Enter}");
    await waitFor(() => expect(asked).toHaveLength(1));
    expect((asked[0] as { text: string }).text).toHaveLength(500);
    expect(box()).toHaveAttribute("maxlength", "500");
  });

  it("asks to drag when a result is clicked with no shot selected", async () => {
    const before = fake.timeline(workId).revision;
    await openFilm();
    await say("找一段有海的");
    const group = await within(log()).findByRole("region", { name: chat.group("海", 6) });
    expect(within(group).getByText(chat.dragToReplace)).toBeInTheDocument();
    await userEvent.click(resultsIn(group)[0]);
    expect(await screen.findByText(chat.dragHint)).toBeInTheDocument();
    expect(fake.timeline(workId).revision).toBe(before);
  });

  it("replaces the shot selected now with a result asked for another (待产品确认)", async () => {
    await openFilm();
    await selectShot(3);
    await say("找一段有海的");
    await within(log()).findByRole("region", { name: chat.group("海", 6) });
    await selectShot(5);
    // 分镜 and back: the conversation is drawn again, the same.
    const group = within(log()).getByRole("region", { name: chat.group("海", 6) });
    expect(within(group).getByText(chat.clickToReplace(5))).toBeInTheDocument();
    await userEvent.click(resultsIn(group)[1]);
    expect(await screen.findByText(messages.done.replace(5))).toBeInTheDocument();
    expect(fake.timeline(workId).shots.find((s) => s.slot === 5)?.anchor).toBe(true);
  });

  it("replaces the shot a result is dropped on", async () => {
    await openFilm();
    await say("找一段有海的");
    const group = await within(log()).findByRole("region", { name: chat.group("海", 6) });
    const dragged = new FakeDataTransfer();
    fireEvent.dragStart(resultsIn(group)[2], { dataTransfer: dragged });
    const slot = 2;
    const target = screen.getByRole("button", { name: messages.shot(slot) });
    fireEvent.dragOver(target, { dataTransfer: dragged });
    fireEvent.drop(target, { dataTransfer: dragged });
    expect(await screen.findByText(messages.done.replace(slot))).toBeInTheDocument();
    expect(fake.timeline(workId).shots.find((s) => s.slot === slot)?.anchor).toBe(true);
  });

  it("closes the box while an edit is made, and while the film exports", async () => {
    let finish: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      finish = resolve;
    });
    server.use(
      http.post("/api/v1/videocut/projects/{projectId}/timeline/edits", async ({ params, request, response }) => {
        const body = await request.json();
        await held;
        return response(200).json(fake.edit(params.projectId, body.baseRevision, body.edit));
      }),
    );
    await openFilm();
    await selectShot(3);
    await say("找一段有海的");
    const group = await within(log()).findByRole("region", { name: chat.group("海", 6) });
    await waitFor(() => expect(box()).toBeEnabled());
    await userEvent.click(resultsIn(group)[0]);
    await waitFor(() => expect(box()).toBeDisabled());
    expect(box()).toHaveAttribute("placeholder", chat.waitingPlaceholder);
    finish();
    await waitFor(() => expect(box()).toBeEnabled());

    act(() => {
      fake.options.advanceOnRead = false;
      fake.export(workId, "e");
    });
    await waitFor(() => expect(box()).toHaveAttribute("placeholder", chat.exportingPlaceholder));
    expect(box()).toBeDisabled();
    for (const result of resultsIn(group)) expect(result).toBeDisabled();
  });

  it("takes the selection away with 针对第 N 镜's ×", async () => {
    await openFilm();
    await selectShot(3);
    await userEvent.click(within(assistant()).getByRole("button", { name: chat.untarget }));
    expect(within(assistant()).queryByText(chat.target(3))).toBeNull();
    expect(screen.getByRole("button", { name: messages.shot(3) })).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByRole("tab", { name: messages.thisShot })).toBeDisabled();
    // The × goes with its line: the focus goes to the box, not the page's top.
    expect(box()).toHaveFocus();
  });

  it("hands the focus to 助手's panel when 针对第 N 镜's × is pressed with the box shut", async () => {
    const answer = holdReply();
    await openFilm();
    await selectShot(3);
    await say("找一段有海的");
    await waitFor(() => expect(box()).toBeDisabled());
    await userEvent.click(within(assistant()).getByRole("button", { name: chat.untarget }));
    expect(screen.getByRole("tabpanel", { name: messages.assistant })).toHaveFocus();
    answer();
    await waitFor(() => expect(box()).toBeEnabled());
  });

  it("keeps the conversation across the tabs", async () => {
    await openFilm();
    await say("加个字幕");
    expect(await within(log()).findByText(chat.notInFirst("字幕"))).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: messages.shot(1) }));
    expect(screen.queryByRole("region", { name: messages.assistant })).toBeNull();
    await userEvent.click(screen.getByRole("tab", { name: messages.assistant }));
    expect(within(log()).getByText("加个字幕")).toBeInTheDocument();
    expect(within(log()).getByText(chat.notInFirst("字幕"))).toBeInTheDocument();
  });

  it("searches and answers in the sample, whose results cannot be put in", async () => {
    await openFilm("示例");
    await say("找一段有海的");
    const group = await within(log()).findByRole("region", { name: chat.group("海", 6) });
    for (const result of resultsIn(group)) {
      expect(result).toBeDisabled();
      expect(result).toHaveAttribute("draggable", "false");
    }
  });
});

describe("赞 and 踩 (M8-7)", () => {
  async function oneReply(text = "找一段有海的") {
    await openFilm();
    await say(text);
    await waitFor(() => expect(within(log()).getAllByRole("article")).toHaveLength(1));
    const reply = within(log()).getAllByRole("article")[0];
    // The fake numbers its replies by project.
    return { reply, id: `reply:${workId}:1` };
  }
  const up = (reply: HTMLElement) => within(reply).getByRole("button", { name: chat.up });
  const down = (reply: HTMLElement) => within(reply).getByRole("button", { name: chat.down });

  it("keeps a 踩 with its reasons and words (点踩并提交原因)", async () => {
    const { reply, id } = await oneReply();
    await userEvent.click(down(reply));
    expect(down(reply)).toHaveAttribute("aria-pressed", "true");
    const layer = within(reply).getByRole("group", { name: chat.whatsWrong });
    for (const reason of Object.values(chat.reasons)) {
      expect(within(layer).getByRole("checkbox", { name: reason })).not.toBeChecked();
    }
    // Nothing is kept before 提交.
    expect(fake.ratingOf(workId, id)).toBeUndefined();
    await userEvent.click(within(layer).getByRole("checkbox", { name: chat.reasons.irrelevant }));
    await userEvent.type(within(layer).getByRole("textbox", { name: chat.wanted }), "想要水下的");
    await userEvent.click(within(layer).getByRole("button", { name: chat.submit }));

    // 已记录，谢谢 is a toast (prototype 678), not a line under the reply.
    expect(await screen.findByText(chat.recorded)).toBeInTheDocument();
    expect(within(reply).queryByText(chat.recorded)).toBeNull();
    expect(within(reply).queryByRole("group", { name: chat.whatsWrong })).toBeNull();
    expect(down(reply)).toHaveAttribute("aria-pressed", "true");
    expect(up(reply)).toHaveAttribute("aria-pressed", "false");
    expect(fake.ratingOf(workId, id)).toEqual({ rating: "down", reasons: ["irrelevant"], text: "想要水下的" });
  });

  it("keeps a 赞 and takes it back on a second click", async () => {
    const { reply, id } = await oneReply("这段是哪天拍的");
    await userEvent.click(up(reply));
    await waitFor(() => expect(up(reply)).toHaveAttribute("aria-pressed", "true"));
    expect(fake.ratingOf(workId, id)).toEqual({ rating: "up" });
    await userEvent.click(up(reply));
    await waitFor(() => expect(up(reply)).toHaveAttribute("aria-pressed", "false"));
    expect(fake.ratingOf(workId, id)).toBeUndefined();
  });

  it("lights neither after 取消, taking back a 赞 given before", async () => {
    const { reply, id } = await oneReply("加个字幕");
    await userEvent.click(up(reply));
    await waitFor(() => expect(fake.ratingOf(workId, id)).toEqual({ rating: "up" }));
    await userEvent.click(down(reply));
    // 赞 and 踩 are one or the other.
    expect(up(reply)).toHaveAttribute("aria-pressed", "false");
    expect(down(reply)).toHaveAttribute("aria-pressed", "true");
    await userEvent.click(within(reply).getByRole("button", { name: messages.cancel }));
    await waitFor(() => expect(fake.ratingOf(workId, id)).toBeUndefined());
    expect(up(reply)).toHaveAttribute("aria-pressed", "false");
    expect(down(reply)).toHaveAttribute("aria-pressed", "false");
  });

  it("turns a kept 踩 into a 赞, and takes a 踩 back on a second click", async () => {
    const { reply, id } = await oneReply("今天天气怎么样");
    await userEvent.click(down(reply));
    await userEvent.click(within(reply).getByRole("button", { name: chat.submit }));
    await waitFor(() => expect(fake.ratingOf(workId, id)).toEqual({ rating: "down", reasons: [] }));
    await userEvent.click(down(reply));
    await waitFor(() => expect(fake.ratingOf(workId, id)).toBeUndefined());
    expect(down(reply)).toHaveAttribute("aria-pressed", "false");

    await userEvent.click(down(reply));
    await userEvent.click(within(reply).getByRole("button", { name: chat.submit }));
    await waitFor(() => expect(down(reply)).toHaveAttribute("aria-pressed", "true"));
    await userEvent.click(up(reply));
    await waitFor(() => expect(fake.ratingOf(workId, id)).toEqual({ rating: "up" }));
    expect(down(reply)).toHaveAttribute("aria-pressed", "false");
  });

  it("keeps the 踩 layer open and says why when the rating is refused", async () => {
    server.use(
      http.post("/api/v1/videocut/projects/{projectId}/assistant/{messageId}/rating", ({ response }) =>
        response(503).json({ error: { code: "videocut_unavailable", message: "x" } }),
      ),
    );
    const { reply } = await oneReply();
    await userEvent.click(down(reply));
    await userEvent.click(within(reply).getByRole("button", { name: chat.submit }));
    expect(await screen.findByText("剪辑中心暂不可用，请稍后重试")).toBeInTheDocument();
    expect(within(reply).getByRole("group", { name: chat.whatsWrong })).toBeInTheDocument();
  });

  it("rates the sample's replies too", async () => {
    await openFilm("示例");
    await say("加个字幕");
    const reply = (await within(log()).findAllByRole("article"))[0];
    await userEvent.click(up(reply));
    await waitFor(() => expect(up(reply)).toHaveAttribute("aria-pressed", "true"));
  });

  it("caps 说说你想要的 at 200 characters", async () => {
    const { reply } = await oneReply();
    await userEvent.click(down(reply));
    expect(within(reply).getByRole("textbox", { name: chat.wanted })).toHaveAttribute("maxlength", "200");
  });
});

// FakeDataTransfer is the little of DataTransfer a drag uses: jsdom has none.
class FakeDataTransfer {
  private data = new Map<string, string>();
  effectAllowed = "none";
  dropEffect = "none";
  get types() {
    return [...this.data.keys()];
  }
  setData(type: string, value: string) {
    this.data.set(type, value);
  }
  getData(type: string) {
    return this.data.get(type) ?? "";
  }
}
