import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { http, server } from "../../../test/server";
import { CUSTOM_STYLE, VenusFake } from "../../mocks/fake";
import { videocutHandlers } from "../../mocks/handlers";
import { localImport } from "../../model/localImport";
import * as tracking from "../../model/track";
import { venusUpload } from "../../model/venusUpload";
import { VideoCutPanel } from "../../VideoCutPanel";
import { sampleStart } from "./Settings";

let fake: VenusFake;
let workId: string;
const file = (name: string, width = 1920, height = 1080) => ({
  name,
  size: 1000,
  modifiedAt: "2026-11-20T08:00:00Z",
  read: true,
  duration: 8,
  width,
  height,
  takenAt: "2026-11-02T20:00:00+08:00",
});

beforeEach(() => {
  fake = new VenusFake({ advanceOnRead: false });
  server.use(...videocutHandlers(fake, http));
  workId = fake.create("k", [file("a.mov"), file("v.mov", 1080, 1920)]).project.id;
  // This tab has the project's files, as after 下一步: 开始生成 needs them here.
  const modified = Date.parse("2026-11-20T08:00:00Z");
  localImport.rechoose(
    fake.project(workId),
    ["a.mov", "v.mov"].map((name) => new File([new Uint8Array(1000)], name, { lastModified: modified })),
  );
  // Generating starts the desktop's upload: venusUpload's, tested there.
  vi.spyOn(venusUpload, "start").mockImplementation(() => undefined);
  // jsdom plays nothing.
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockReturnValue();
});

afterEach(() => localImport.clear());

// poll is how often the panel reads the project again; a test that moves a
// fake clock on gives a long one, or every read in between runs (#719 review 3).
async function open(poll = 30) {
  render(<VideoCutPanel poll={poll} />);
  await userEvent.click(await screen.findByRole("button", { name: fake.project(workId).name }));
  return screen.findByRole("region", { name: "选择音乐" });
}

describe("生成设置", () => {
  it("counts only explicit preview and full song clicks, including stops and failed plays", async () => {
    const music = await open();
    const log = vi.spyOn(tracking, "trackProjectEvent");
    const preview = await within(music).findByRole("button", { name: "试听 夏日" });
    const whole = within(music).getByRole("button", { name: "听整首 夏日" });
    await userEvent.click(preview);
    await userEvent.click(whole);
    await userEvent.click(whole);
    vi.mocked(HTMLMediaElement.prototype.play).mockRejectedValueOnce(new Error("blocked"));
    await userEvent.click(preview);
    await userEvent.click(within(music).getByRole("radio", { name: "回家" }));
    expect(log.mock.calls.map(([id, e]) => [id, e.name, e.data?.action])).toEqual([
      [workId, "prep_music_preview_click", "play"],
      [workId, "prep_music_full_click", "play"],
      [workId, "prep_music_full_click", "stop"],
      [workId, "prep_music_preview_click", "play"],
    ]);
  });

  it("uses the inline catalog, a song's own length beside it", async () => {
    const music = await open();
    const radios = await within(music).findAllByRole("radio");
    expect(radios).toHaveLength(6);
    expect(radios[0]).toHaveAttribute("aria-checked", "true");
    expect(within(music).getByText("欢快 · 01:36")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "导入音乐" })).toBeNull();
    await userEvent.click(within(music).getByRole("radio", { name: "初雪" }));
    await waitFor(() => expect(fake.project(workId).settings.song?.id).toBe("builtin:snow"));
  });

  it("plays the marked eight seconds or the whole song independently of selection", async () => {
    const music = await open();
    const sample = await within(music).findByRole("button", { name: "试听 在路上" });
    const whole = within(music).getByRole("button", { name: "听整首 在路上" });
    await userEvent.click(sample);
    const audio = vi.mocked(HTMLMediaElement.prototype.play).mock.contexts.at(-1) as HTMLAudioElement;
    expect(audio.src).toContain("/api/v1/videocut/songs/builtin%3Aroad/audio");
    expect(audio.currentTime).toBe(58);
    expect(sample).toHaveAttribute("aria-pressed", "true");
    expect(whole).toHaveAttribute("aria-pressed", "false");
    audio.currentTime = 65.9;
    fireEvent.timeUpdate(audio);
    expect(sample).toHaveAttribute("aria-pressed", "true");
    audio.currentTime = 66;
    fireEvent.timeUpdate(audio);
    expect(sample).toHaveAttribute("aria-pressed", "false");
    await userEvent.click(whole);
    const full = vi.mocked(HTMLMediaElement.prototype.play).mock.contexts.at(-1) as HTMLAudioElement;
    expect(full.currentTime).toBe(0);
    expect(whole).toHaveAttribute("aria-pressed", "true");
    fireEvent.error(audio);
    expect(whole).toHaveAttribute("aria-pressed", "true");
    await userEvent.click(whole);
    expect(whole).toHaveAttribute("aria-pressed", "false");
    expect(fake.project(workId).settings.song?.id).toBe("builtin:summer");
  });

  it("stops the other preview on a new selection and ignores late failures", async () => {
    const music = await open();
    let reject = () => {};
    vi.mocked(HTMLMediaElement.prototype.play).mockReturnValueOnce(
      new Promise<void>((_, fail) => {
        reject = fail;
      }),
    );
    await userEvent.click(await within(music).findByRole("button", { name: "试听 夏日" }));
    const whole = within(music).getByRole("button", { name: "听整首 在路上" });
    await userEvent.click(whole);
    await act(async () => reject());
    expect(whole).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByText("无法播放这首音乐，请重试")).toBeNull();
    await userEvent.click(within(music).getByRole("radio", { name: "回家" }));
    expect(whole).toHaveAttribute("aria-pressed", "false");
  });

  it("takes the middle eight seconds when unmarked, and all of a short track", () => {
    expect(sampleStart({ duration: 16 })).toBe(4);
    expect(sampleStart({ duration: 7, highlightStart: 4 })).toBe(0);
    expect(sampleStart({ duration: 13, highlightStart: 10 })).toBe(10);
  });

  it("shows playback errors without changing selection", async () => {
    const music = await open();
    const play = await within(music).findByRole("button", { name: "试听 在路上" });
    vi.mocked(HTMLMediaElement.prototype.play).mockRejectedValueOnce(new Error("no source"));
    await userEvent.click(play);
    expect(await screen.findByText("无法播放这首音乐，请重试")).toBeInTheDocument();
    expect(play).toHaveAttribute("aria-pressed", "false");
    expect(fake.project(workId).settings.song?.id).toBe("builtin:summer");
  });

  it("goes back to the song chosen before even after the window was opened again (M4-1)", async () => {
    let music = await open();
    await userEvent.click(await within(music).findByRole("radio", { name: "回家" }));
    await waitFor(() => expect(fake.project(workId).settings.song?.title).toBe("回家"));
    const chosen = fake.project(workId).settings.song?.id;
    fake.chooseSong(workId, { source: "imported", id: "song:我的歌.mp3", title: "我的歌" });
    // The window closed and opened again while the song was analysed.
    cleanup();
    music = await open();
    expect(await within(music).findByText("我的歌")).toBeInTheDocument();
    fake.songUnusable(workId);
    expect(await screen.findByText("这首歌识别不到节拍，换一首")).toBeInTheDocument();
    await waitFor(() => expect(fake.project(workId).settings.song?.id).toBe(chosen));
  });

  it("goes to the catalog's default from a song the catalog no longer has, and says so", async () => {
    const settings = fake.project(workId).settings;
    // The catalog was replaced: the project's song is not in it.
    settings.song = { source: "builtin", id: "builtin:gone", title: "旧歌", duration: 90, status: "unusable" };
    await open();
    expect(await screen.findByText("原来的配乐已不在曲库里，换成了「夏日」")).toBeInTheDocument();
    await waitFor(() => expect(fake.project(workId).settings.song?.id).toBe("builtin:summer"));
  });

  it("tries the catalog's default again when choosing it failed", async () => {
    const settings = fake.project(workId).settings;
    settings.song = { source: "builtin", id: "builtin:gone", title: "旧歌", duration: 90, status: "unusable" };
    // The first change does not reach the server.
    server.use(
      http.patch("/api/v1/videocut/projects/{projectId}/settings", () => HttpResponse.error(), { once: true }),
    );
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await open();
      expect(await screen.findByText("原来的配乐已不在曲库里，换成了「夏日」")).toBeInTheDocument();
      await act(() => vi.advanceTimersByTimeAsync(1_000));
      expect(fake.project(workId).settings.song?.id).toBe("builtin:gone");
      // A while later it is tried again, and not said again.
      await act(() => vi.advanceTimersByTimeAsync(10_000));
      await waitFor(() => expect(fake.project(workId).settings.song?.id).toBe("builtin:summer"));
      // The first toast is gone by now: a second would show.
      expect(screen.queryByText("原来的配乐已不在曲库里，换成了「夏日」")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("takes 开始生成 while a song is still saved, and generates with it once saved", async () => {
    const music = await open();
    let release = () => {};
    const saving = new Promise<void>((go) => {
      release = go;
    });
    server.use(
      http.patch("/api/v1/videocut/projects/{projectId}/settings", async () => {
        await saving;
        return undefined;
      }),
    );
    const generated = vi.spyOn(fake, "generate");
    await userEvent.click(await within(music).findByRole("radio", { name: "初雪" }));
    await userEvent.click(screen.getByRole("button", { name: "开始 AI 剪辑" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "开始 AI 剪辑" })).toBeDisabled());
    // The time a request sent at once would take.
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(generated).not.toHaveBeenCalled();
    release();
    await waitFor(() => expect(generated).toHaveBeenCalledOnce());
    expect(fake.project(workId).settings.song?.id).toBe("builtin:snow");
  });

  it("sets the aspect independently of the file filter", async () => {
    await open();
    const aspect = screen.getByRole("region", { name: "画面比例" });

    expect(await within(aspect).findByRole("radio", { name: "横屏 16:9" })).toHaveAttribute("aria-checked", "true");
    await userEvent.click(within(aspect).getByRole("radio", { name: "竖屏 9:16" }));
    await waitFor(() => expect(fake.project(workId).settings.aspect).toBe("9:16"));
    await userEvent.click(screen.getByRole("button", { name: "横屏 1" }));
    expect(within(aspect).getByRole("radio", { name: "竖屏 9:16" })).toHaveAttribute("aria-checked", "true");
  });

  it("offers the song's three lengths, the recommended one chosen until the member chooses", async () => {
    await open();
    const picker = () => within(screen.getByRole("radiogroup", { name: "成片时长" }));
    expect(
      picker()
        .getAllByRole("radio")
        .map((radio) => radio.textContent),
    ).toEqual(["30 秒 一段主歌推荐", "46 秒 主歌加副歌", "1 分 12 秒 完整主副歌"]);
    expect(picker().getByRole("radio", { name: /一段主歌/ })).toHaveAttribute("aria-checked", "true");
    await userEvent.click(picker().getByRole("radio", { name: /完整主副歌/ }));
    await waitFor(() =>
      expect(fake.project(workId).settings).toMatchObject({ length: "full", lengthMode: "manual", filmDuration: 72 }),
    );
    // Another song leaves the member's choice, and the recommendation.
    await userEvent.click(screen.getByRole("radio", { name: "回家" }));
    await waitFor(() => expect(fake.project(workId).settings.song?.title).toBe("回家"));
    expect(picker().getByRole("radio", { name: /完整主副歌/ })).toHaveAttribute("aria-checked", "true");
    expect(picker().getByRole("radio", { name: /推荐/ })).toHaveTextContent("一段主歌");
  });

  it("offers only the lengths the song has, and none while it is analysed", async () => {
    const { settings } = fake.project(workId);
    settings.lengths = settings.lengths?.slice(0, 2);
    await open();
    const length = screen.getByRole("region", { name: "成片时长" });
    expect(within(length).getAllByRole("radio")).toHaveLength(2);
    fake.chooseSong(workId, { source: "imported", id: "song:我的歌.mp3", title: "我的歌" });
    expect(await within(length).findByText("—")).toBeInTheDocument();
    expect(within(length).queryByRole("radio")).toBeNull();
    fake.songReady(workId);
    expect(await within(length).findAllByRole("radio")).toHaveLength(3);
  });

  it("offers 智能推荐 alone, the other three greyed as 未开放 (用户 12-30)", async () => {
    await open();
    const style = screen.getByRole("region", { name: "剪辑风格" });
    expect(await within(style).findByRole("radio", { name: "智能推荐" })).toHaveAttribute("aria-checked", "true");
    expect(
      within(style)
        .getAllByRole("radio")
        .map((radio) => radio.textContent),
    ).toEqual(["智能推荐", "人物优先 未开放", "风景优先 未开放", "时间顺序 未开放"]);
    expect(within(style).queryByRole("textbox")).toBeNull();
    const smart = within(style).getByRole("radio", { name: "智能推荐" });
    expect(smart).not.toHaveAttribute("aria-disabled");
    const change = vi.spyOn(fake, "settings");
    for (const name of ["人物优先 未开放", "风景优先 未开放", "时间顺序 未开放"]) {
      const closed = within(style).getByRole("radio", { name });
      expect(closed).toHaveAttribute("aria-disabled", "true");
      expect(closed).toHaveAttribute("aria-checked", "false");
      await userEvent.click(closed);
      // The keyboard reaches it, and pressing it does nothing either.
      closed.focus();
      expect(closed).toHaveFocus();
      await userEvent.keyboard("{Enter} ");
    }
    // One that can be chosen goes through, and nothing did before it.
    await userEvent.click(smart);
    await waitFor(() => expect(change).toHaveBeenCalled());
    expect(change.mock.calls).toEqual([[workId, { style: "smart" }]]);
    expect(smart).toHaveAttribute("aria-checked", "true");
  });

  it("shows the film's length while the catalog is not in (交叉评审)", async () => {
    server.use(
      http.get("/api/v1/videocut/catalog", () =>
        HttpResponse.json({ error: { code: "internal", message: "down" } }, { status: 500 }),
      ),
    );
    const music = await open();
    expect(await screen.findByRole("radio", { name: /一段主歌/ })).toBeChecked();
    expect(within(music).queryByRole("radiogroup")).toBeNull();
  });

  it("shows the catalog default for a saved 自定义 style (交叉评审 #1076)", async () => {
    const saved = { style: CUSTOM_STYLE, styleText: "多用夕阳镜头" };
    fake.settings(workId, saved);
    await open();
    const style = screen.getByRole("radiogroup", { name: "剪辑风格" });
    expect(await within(style).findByRole("radio", { name: "智能推荐" })).toHaveAttribute("aria-checked", "true");
    expect(fake.project(workId).settings).toMatchObject(saved);
  });

  it("shows 智能推荐 for a style chosen before it was closed, and keeps it (用户 12-30)", async () => {
    fake.project(workId).settings.style = "scenery";
    await open();
    const style = screen.getByRole("radiogroup", { name: "剪辑风格" });
    expect(await within(style).findByRole("radio", { name: "智能推荐" })).toHaveAttribute("aria-checked", "true");
    expect(within(style).getByRole("radio", { name: /风景优先/ })).toHaveAttribute("aria-checked", "false");
    expect(fake.project(workId).settings.style).toBe("scenery");
  });

  it("reads only once generating was asked for", async () => {
    fake.generate(workId, "g");
    fake.interrupt(workId);
    await open();
    expect(await screen.findByRole("radio", { name: "竖屏 9:16" })).toBeDisabled();
    expect(screen.getByRole("radio", { name: "智能推荐" })).toBeDisabled();
    expect(screen.getByRole("radio", { name: /人物优先/ })).toBeDisabled();
    expect(screen.getByRole("radio", { name: /一段主歌/ })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "音乐库" })).toBeNull();
  });
});
