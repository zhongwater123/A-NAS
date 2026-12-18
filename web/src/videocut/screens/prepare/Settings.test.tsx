import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { http, server } from "../../../test/server";
import { CUSTOM_STYLE, VenusFake } from "../../mocks/fake";
import { videocutHandlers } from "../../mocks/handlers";
import { localImport } from "../../model/localImport";
import { venusUpload } from "../../model/venusUpload";
import { VideoCutPanel } from "../../VideoCutPanel";

// The picker opens with chooseFiles; here it hands over chosen.
const picked = vi.hoisted(() => ({ files: [] as File[] }));
vi.mock("../../../lib/pickedFiles", async (actual) => ({
  ...(await actual<typeof import("../../../lib/pickedFiles")>()),
  chooseFiles: (_options: unknown, onChosen: (files: File[]) => void) => onChosen(picked.files),
}));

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
  return screen.findByRole("region", { name: "配乐" });
}

describe("生成设置", () => {
  it("chooses one of three songs or one of 音乐库, by mood (M4-1)", async () => {
    const music = await open();
    const radios = await within(music).findAllByRole("radio");
    expect(radios.map((radio) => radio.textContent)).toEqual(["夏日", "在路上", "回家"]);
    expect(radios[0]).toHaveAttribute("aria-checked", "true");
    await userEvent.click(within(music).getByRole("button", { name: "音乐库" }));
    const library = await screen.findByRole("dialog", { name: "音乐库" });
    // The five categories in order, those with songs.
    expect(
      within(library)
        .getAllByRole("region")
        .map((region) => region.getAttribute("aria-label")),
    ).toEqual(["动感", "欢快", "轻松", "静谧", "自然"]);
    const calm = within(library).getByRole("region", { name: "静谧" });
    await userEvent.click(within(calm).getByRole("radio", { name: "初雪" }));
    expect(await screen.findByText("已选用「初雪」")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() =>
      expect(within(music).getByRole("radio", { name: "初雪" })).toHaveAttribute("aria-checked", "true"),
    );
    expect(fake.project(workId).settings.song?.id).toBe("builtin:snow");
  });

  it("listens to a song's highlight, then offers the whole song, with no progress bar (M4-1, A.1)", async () => {
    const music = await open(60_000);
    const row = (title: string) => within(music).getByRole("radio", { name: title }).parentElement as HTMLElement;
    // The pointer on 试听 reads what a click plays (the prototype's title).
    expect(await within(music).findByRole("button", { name: "试听 夏日" })).toHaveAttribute("title", "试听15秒");
    // By default: 试听, the title, its category and its length.
    expect(within(row("夏日")).queryByText("听整首")).toBeNull();
    expect(within(row("夏日")).getByText("欢快")).toBeInTheDocument();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      await user.click(within(music).getByRole("button", { name: "试听 夏日" }));
      const audio = music.querySelector("audio") as HTMLAudioElement;
      expect(audio.src).toContain("/api/v1/videocut/songs/builtin%3Asummer/audio");
      expect(audio.currentTime).toBe(42);
      expect(within(row("夏日")).getByText("试听中")).toBeInTheDocument();
      expect(within(row("夏日")).getByRole("button", { name: "停止 夏日" })).toHaveAttribute("title", "停止");
      expect(within(row("夏日")).getByRole("button", { name: "听整首" })).toHaveAttribute("title", "从头播放整首");
      // The 15 seconds count from when it plays: a slow load does not cut them short.
      await act(() => vi.advanceTimersByTimeAsync(5_000));
      expect(within(row("夏日")).getByText("试听中")).toBeInTheDocument();
      fireEvent.playing(audio);
      await act(() => vi.advanceTimersByTimeAsync(14_000));
      expect(within(row("夏日")).getByText("试听中")).toBeInTheDocument();
      // 15 seconds on, 试听中 goes and 听整首 stays.
      await act(() => vi.advanceTimersByTimeAsync(1_000));
      expect(within(row("夏日")).queryByText("试听中")).toBeNull();
      await user.click(within(row("夏日")).getByRole("button", { name: "听整首" }));
      expect(audio.currentTime).toBe(0);
      expect(within(row("夏日")).getByText("播放中")).toBeInTheDocument();
      expect(within(row("夏日")).getByRole("button", { name: "停止" })).toBeInTheDocument();
      // Another row puts this one back.
      await user.click(within(music).getByRole("button", { name: "试听 在路上" }));
      expect(within(row("夏日")).queryByText("播放中")).toBeNull();
      expect(within(row("夏日")).queryByRole("button", { name: "停止" })).toBeNull();
      expect(within(row("在路上")).getByText("试听中")).toBeInTheDocument();
      expect(music.querySelector("progress, [role='progressbar']")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("puts a row back when its song cannot be played", async () => {
    const music = await open();
    const row = (title: string) => within(music).getByRole("radio", { name: title }).parentElement as HTMLElement;
    // The browser refuses it, as when the file cannot be loaded.
    vi.mocked(HTMLMediaElement.prototype.play).mockRejectedValueOnce(
      new DOMException("no source", "NotSupportedError"),
    );
    await userEvent.click(await within(music).findByRole("button", { name: "试听 夏日" }));
    await waitFor(() => expect(within(row("夏日")).queryByText("试听中")).toBeNull());
    expect(within(music).getByRole("button", { name: "试听 夏日" })).toBeInTheDocument();
    // An error once it played puts it back too.
    await userEvent.click(within(music).getByRole("button", { name: "试听 在路上" }));
    expect(within(row("在路上")).getByText("试听中")).toBeInTheDocument();
    fireEvent.error(music.querySelector("audio") as HTMLAudioElement);
    expect(within(row("在路上")).queryByText("试听中")).toBeNull();
  });

  it("imports a song, and goes back to the song before when it has no beats", async () => {
    const music = await open();
    await within(music).findAllByRole("radio");
    picked.files = [new File(["x"], "我的歌.flac")];
    await userEvent.click(within(music).getByRole("button", { name: "导入音乐" }));
    expect(await screen.findByText("导入失败·不支持的格式，请用MP3、M4A或WAV")).toBeInTheDocument();
    picked.files = [new File(["x"], "我的歌.mp3")];
    await userEvent.click(within(music).getByRole("button", { name: "导入音乐" }));
    expect(await within(music).findByText("我的歌")).toBeInTheDocument();
    // Heard at once, while its beats are analysed: from its start (用户 12-11),
    // and its 试听 says so, not 15 seconds.
    expect(within(music).getByText("分析节拍中")).toBeInTheDocument();
    expect(within(music).getByRole("button", { name: "试听 我的歌" })).toHaveAttribute("title", "从头试听");
    // 夏日 plays from its highlight; the imported song then starts over.
    await userEvent.click(within(music).getByRole("button", { name: "试听 夏日" }));
    const audio = music.querySelector("audio") as HTMLAudioElement;
    expect(audio.currentTime).toBe(42);
    await userEvent.click(within(music).getByRole("button", { name: "试听 我的歌" }));
    expect(audio.src).toContain(`/api/v1/videocut/projects/${encodeURIComponent(workId)}/song/audio`);
    expect(audio.currentTime).toBe(0);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      // The unanalysed song keeps playing past the highlight cut (用户 12-11).
      fireEvent.playing(audio);
      await act(() => vi.advanceTimersByTimeAsync(15_000));
      expect(within(music).getByRole("button", { name: "停止 我的歌" })).toHaveTextContent("■");
    } finally {
      vi.useRealTimers();
    }
    await userEvent.click(within(music).getByRole("button", { name: "停止 我的歌" }));
    expect(within(music).getByRole("button", { name: "试听 我的歌" })).toHaveTextContent("▶");
    // Analysed, 试听 plays its highlight.
    fake.songReady(workId);
    await waitFor(() => expect(within(music).queryByText("分析节拍中")).toBeNull());
    expect(within(music).getByRole("button", { name: "试听 我的歌" })).toHaveAttribute("title", "试听15秒");
    await userEvent.click(within(music).getByRole("button", { name: "试听 我的歌" }));
    expect(audio.currentTime).toBe(20);
    // Its analysis finds no beats.
    fake.songUnusable(workId);
    expect(await screen.findByText("这首歌识别不到节拍，换一首")).toBeInTheDocument();
    await waitFor(() => expect(fake.project(workId).settings.song?.id).toBe("builtin:summer"));
    // The same file again is the same song: it goes back again.
    await userEvent.click(within(music).getByRole("button", { name: "导入音乐" }));
    expect(await within(music).findByText("我的歌")).toBeInTheDocument();
    fake.songUnusable(workId);
    await waitFor(() => expect(fake.project(workId).settings.song?.id).toBe("builtin:summer"));
  });

  it("stops and clears an imported song when its row goes (交叉评审 #1076)", async () => {
    const song = { source: "imported", id: "song:我的歌.mp3", title: "我的歌" } as const;
    fake.chooseSong(workId, song);
    const music = await open();
    await userEvent.click(await within(music).findByRole("button", { name: "试听 我的歌" }));
    expect(within(music).getByText("试听中")).toBeInTheDocument();
    const paused = vi.mocked(HTMLMediaElement.prototype.pause).mock.calls.length;
    fake.songUnusable(workId);
    await waitFor(() => expect(within(music).queryByText("我的歌")).toBeNull());
    expect(vi.mocked(HTMLMediaElement.prototype.pause).mock.calls.length).toBeGreaterThan(paused);
    expect(within(music).queryByText("试听中")).toBeNull();
    // The server returns the same row again (交叉评审 #1076).
    fake.chooseSong(workId, song);
    expect(await within(music).findByRole("button", { name: "试听 我的歌" })).toBeInTheDocument();
  });

  // #952 P2-2: the server's refusal in the words of PRD A.3.
  it("says how long a song has to be when the server refuses its length", async () => {
    server.use(
      http.post("/api/v1/videocut/projects/{projectId}/song/import", ({ response }) =>
        response(422).json({ error: { code: "song_length", message: "x" } }),
      ),
    );
    const music = await open();
    await within(music).findAllByRole("radio");
    picked.files = [new File(["x"], "短歌.m4a")];
    await userEvent.click(within(music).getByRole("button", { name: "导入音乐" }));
    expect(await screen.findByText("歌曲要在30秒到8分钟之间")).toBeInTheDocument();
  });

  it("goes back to the song chosen before even after the window was opened again (M4-1)", async () => {
    let music = await open();
    await userEvent.click(await within(music).findByRole("radio", { name: "回家" }));
    await waitFor(() => expect(fake.project(workId).settings.song?.title).toBe("回家"));
    const chosen = fake.project(workId).settings.song?.id;
    picked.files = [new File(["x"], "我的歌.mp3")];
    await userEvent.click(within(music).getByRole("button", { name: "导入音乐" }));
    expect(await within(music).findByText("我的歌")).toBeInTheDocument();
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

  it("sets the aspect by the files until the member chooses one (M4-2)", async () => {
    await open();
    const aspect = screen.getByRole("region", { name: "比例" });
    expect(within(aspect).getByText("已按素材自动选择")).toBeInTheDocument();
    // One each way: landscape.
    expect(await within(aspect).findByRole("radio", { name: "横屏 16:9" })).toHaveAttribute("aria-checked", "true");
    await userEvent.click(within(aspect).getByRole("radio", { name: "竖屏 9:16" }));
    expect(await within(aspect).findByText("手动选择")).toBeInTheDocument();
    expect(within(aspect).getByRole("radio", { name: "竖屏 9:16" })).toHaveAttribute("aria-checked", "true");
  });

  it("shows the film's length, and the four styles without 自定义 or words (M4-3, M4-4, 用户 12-11)", async () => {
    await open();
    // On 配乐's label row.
    expect(
      await within(screen.getByRole("region", { name: "配乐" })).findByText("成片长度·主歌 + 副歌·约0:30"),
    ).toBeInTheDocument();
    const style = screen.getByRole("region", { name: "剪辑风格" });
    expect(await within(style).findByRole("radio", { name: "智能推荐" })).toHaveAttribute("aria-checked", "true");
    expect(
      within(style)
        .getAllByRole("radio")
        .map((radio) => radio.textContent),
    ).toEqual(["智能推荐", "人物优先", "风景优先", "时间顺序"]);
    expect(within(style).queryByRole("textbox")).toBeNull();
    await userEvent.click(within(style).getByRole("radio", { name: "人物优先" }));
    await waitFor(() => expect(fake.project(workId).settings.style).toBe("people"));
    expect(within(style).getByRole("radio", { name: "人物优先" })).toHaveAttribute("aria-checked", "true");
  });

  it("shows the film's length while the catalog is not in (交叉评审)", async () => {
    server.use(
      http.get("/api/v1/videocut/catalog", () =>
        HttpResponse.json({ error: { code: "internal", message: "down" } }, { status: 500 }),
      ),
    );
    const music = await open();
    expect(await within(music).findByText("成片长度·主歌 + 副歌·约0:30")).toBeInTheDocument();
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

  it("saves the style while a song uploads, and 开始生成 waits for the song (M4-1, M4-5)", async () => {
    let arrive = () => {};
    const arrived = new Promise<void>((resolve) => (arrive = resolve));
    server.use(
      http.post("/api/v1/videocut/projects/{projectId}/song/import", async ({ params, response }) => {
        await arrived;
        return response(200).json(
          fake.chooseSong(params.projectId, { source: "imported", id: "song:我的歌.mp3", title: "我的歌.mp3" }),
        );
      }),
    );
    const music = await open();
    await within(music).findAllByRole("radio");
    picked.files = [new File(["x"], "我的歌.mp3")];
    await userEvent.click(within(music).getByRole("button", { name: "导入音乐" }));
    // The song still uploading, the style is saved at once.
    const style = screen.getByRole("region", { name: "剪辑风格" });
    await userEvent.click(await within(style).findByRole("radio", { name: "人物优先" }));
    await waitFor(() => expect(fake.project(workId).settings.style).toBe("people"));
    // 开始生成 waits for the song, which then is the snapshot's.
    await userEvent.click(screen.getByRole("button", { name: "开始生成" }));
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(fake.project(workId).state).toBe("pending");
    arrive();
    await waitFor(() => expect(fake.project(workId).state).toBe("uploading"));
    expect(fake.project(workId).settings.song?.id).toBe("song:我的歌.mp3");
  });

  it("reads only once generating was asked for", async () => {
    fake.generate(workId, "g");
    fake.interrupt(workId);
    await open();
    expect(await screen.findByRole("radio", { name: "竖屏 9:16" })).toBeDisabled();
    expect(screen.getByRole("radio", { name: "人物优先" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "音乐库" })).toBeNull();
  });
});
