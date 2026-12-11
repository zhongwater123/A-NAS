import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { http, server } from "../../../test/server";
import { localImport } from "../../app/localImport";
import { venusUpload } from "../../app/venusUpload";
import { VenusFake } from "../../mocks/fake";
import { videocutHandlers } from "../../mocks/handlers";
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
    await within(music).findByRole("button", { name: "试听 夏日" });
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
      expect(within(row("夏日")).getByRole("button", { name: "听整首" })).toBeInTheDocument();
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
    // Analysed, 试听 plays its highlight from the project's song.
    fake.songReady(workId);
    await userEvent.click(await within(music).findByRole("button", { name: "试听 我的歌" }));
    const audio = music.querySelector("audio") as HTMLAudioElement;
    expect(audio.src).toContain(`/api/v1/videocut/projects/${encodeURIComponent(workId)}/song/audio`);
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

  it.each(["ready", "unusable"] as const)("keeps a recovery's retired song when it is %s", async (status) => {
    fake.generate(workId, "g");
    fake.fail(workId, "generate", "too_few_assets");
    const work = fake.prepareFailed(workId);
    work.settings.song = {
      source: "builtin",
      id: "builtin:retired",
      title: "旧歌",
      duration: 90,
      status,
      ...(status === "ready" && { highlightStart: 20 }),
    };
    const music = await open();
    expect(await within(music).findByRole("radio", { name: "旧歌" })).toHaveAttribute("aria-checked", "true");
    if (status === "ready") {
      await userEvent.click(within(music).getByRole("button", { name: "试听 旧歌" }));
      expect(music.querySelector("audio")?.src).toContain("/song/audio");
    } else {
      expect(within(music).getByText("不可用")).toBeInTheDocument();
      expect(within(music).queryByRole("button", { name: "试听 旧歌" })).toBeNull();
    }
    expect(fake.project(workId).settings.song?.id).toBe("builtin:retired");
    await userEvent.click(within(music).getByRole("radio", { name: "回家" }));
    await waitFor(() => expect(fake.project(workId).settings.song?.title).toBe("回家"));
  });

  it("keeps the unavailable recovery song distinct from a replacement with the same ID", async () => {
    fake.generate(workId, "g");
    fake.fail(workId, "generate", "too_few_assets");
    fake.prepareFailed(workId).settings.song = {
      source: "builtin",
      id: "builtin:summer",
      title: "旧版夏日",
      duration: 90,
      status: "unusable",
    };
    const music = within(await open());
    expect(await music.findByRole("radio", { name: "旧版夏日" })).toHaveAttribute("aria-checked", "true");
    expect(music.getByText("不可用")).toBeInTheDocument();
    const current = music.getByRole("radio", { name: "夏日" });
    expect(current).toHaveAttribute("aria-checked", "false");
    await userEvent.click(current);
    await waitFor(() => expect(current).toHaveAttribute("aria-checked", "true"));
    expect(fake.project(workId).settings.song?.title).toBe("夏日");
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

  it("shows the film's length, and saves 自定义's words (M4-3, M4-4)", async () => {
    await open();
    expect(screen.getByText("主歌 + 副歌·约0:30")).toBeInTheDocument();
    const style = screen.getByRole("region", { name: "剪辑风格" });
    expect(await within(style).findByRole("radio", { name: "智能推荐" })).toHaveAttribute("aria-checked", "true");
    await userEvent.click(within(style).getByRole("radio", { name: "自定义" }));
    const text = await within(style).findByRole("textbox", { name: "自定义" });
    expect(text).toHaveAttribute("placeholder", "用一句话说想要的剪法，或直接贴脚本");
    // At most 100 characters, as the server takes.
    expect(text).toHaveAttribute("maxlength", "100");
    await userEvent.type(text, "先风景后人物");
    await waitFor(() => expect(fake.project(workId).settings.styleText).toBe("先风景后人物"), { timeout: 3000 });
    // The words stay, and follow any style's sentence (#778).
    await userEvent.click(within(style).getByRole("radio", { name: "人物优先" }));
    await waitFor(() => expect(fake.project(workId).settings.style).toBe("people"));
    expect(within(style).getByRole("textbox", { name: "自定义" })).toHaveValue("先风景后人物");
    expect(fake.project(workId).settings.styleText).toBe("先风景后人物");
  });

  it("takes the member's words with any style, saying they follow its sentence (M4-4)", async () => {
    await open();
    const style = screen.getByRole("region", { name: "剪辑风格" });
    expect(await within(style).findByRole("radio", { name: "智能推荐" })).toHaveAttribute("aria-checked", "true");
    const text = within(style).getByRole("textbox", { name: "自定义" });
    expect(text).toHaveAccessibleDescription("这段话会接在所选风格后面；选“自定义”时只用这段话");
    await userEvent.type(text, "多拍孩子的笑脸");
    await waitFor(() => expect(fake.project(workId).settings.styleText).toBe("多拍孩子的笑脸"), { timeout: 3000 });
  });

  it("shows the words the project has when saving 自定义's words fails (M4-4)", async () => {
    await open();
    const style = screen.getByRole("region", { name: "剪辑风格" });
    const text = await within(style).findByRole("textbox", { name: "自定义" });
    await userEvent.type(text, "多拍孩子的笑脸");
    await waitFor(() => expect(fake.project(workId).settings.styleText).toBe("多拍孩子的笑脸"), { timeout: 3000 });
    server.use(
      http.patch("/api/v1/videocut/projects/{projectId}/settings", ({ response }) =>
        response(409).json({ error: { code: "project_state", message: "x" } }),
      ),
    );
    await userEvent.type(text, "，少拍风景");
    fireEvent.blur(text);
    // Not saved: 开始生成 would take the words before, so the field shows them.
    await waitFor(() => expect(text).toHaveValue("多拍孩子的笑脸"));
    expect(fake.project(workId).settings.styleText).toBe("多拍孩子的笑脸");
  });

  it("keeps 自定义's last words when 开始生成 follows at once (M4-4, M4-5)", async () => {
    await open();
    const style = screen.getByRole("region", { name: "剪辑风格" });
    await userEvent.click(await within(style).findByRole("radio", { name: "自定义" }));
    await userEvent.type(await within(style).findByRole("textbox", { name: "自定义" }), "先风景后人物");
    // Well within the pause that saves the words.
    await userEvent.click(screen.getByRole("button", { name: "开始生成" }));
    await waitFor(() => expect(fake.project(workId).state).toBe("uploading"));
    expect(fake.project(workId).settings.styleText).toBe("先风景后人物");
    // Nothing refused; the film page's 生成设置 (M5-2) says the settings cannot change from now on.
    expect(screen.queryByText(/不能|失败/, { ignore: "[aria-label='生成设置'] *" })).toBeNull();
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
