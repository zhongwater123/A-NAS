import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { http, server } from "../../../test/server";
import { catalog, VenusFake } from "../../mocks/fake";
import { videocutHandlers } from "../../mocks/handlers";
import { venusUpload } from "../../model/venusUpload";
import { messages } from "../../ui/messages";
import { VideoCutPanel } from "./LegacyPanel";

// 生成中, 生成失败 and 生成设置 (M5) on the stand-ins, through the shell as a
// member gets there: the start page's card opens the project. The fake does
// not move by itself here: each step() is the server going on, and the
// page's next read (every 30 ms) shows it.
let fake: VenusFake;

const file = (name: string) => ({
  name,
  size: 1000,
  modifiedAt: "2026-11-20T08:00:00Z",
  read: true,
  duration: 8,
  takenAt: "2026-11-02T20:00:00+08:00",
});

beforeEach(() => {
  localStorage.clear();
  fake = new VenusFake({ advanceOnRead: false });
  server.use(...videocutHandlers(fake, http));
  // The desktop's upload is venusUpload's, tested there; the fake's files arrive by themselves.
  vi.spyOn(venusUpload, "start").mockImplementation(() => undefined);
});

afterEach(() => vi.restoreAllMocks());

// generating makes a project and asks for its film: it is uploading.
function generating(key: string, name = `${key}.mp4`) {
  const id = fake.create(key, [file(name)]).project.id;
  fake.generate(id, `${key}:g`);
  return id;
}

async function open(id: string) {
  const page = render(<VideoCutPanel poll={30} />);
  await userEvent.click(await screen.findByRole("button", { name: fake.project(id).name }));
  return page;
}

const bar = (name: string) => screen.getByRole("progressbar", { name });

const settings = () => screen.getByRole("region", { name: messages.makingInspector });
const row = (name: string) => within(settings()).getByText(name).nextElementSibling as HTMLElement;

describe("生成中 (M5-1)", () => {
  it("walks 上传 → 分析 → 生成 → 已完成: — until arranging starts, the estimate, then the film", async () => {
    const id = generating("a");
    await open(id);
    // Uploading: nothing counted yet, nothing to analyse, no estimate, generate —.
    expect(await screen.findByText(messages.status.generating)).toBeInTheDocument();
    expect(bar(messages.makingBars.upload)).toHaveAttribute("aria-valuetext", "0 / 1");
    expect(bar(messages.makingBars.analysis)).toHaveAttribute("aria-valuetext", "0 / 0");
    // Nothing uploaded: the analysis bar has no range, only its words.
    expect(bar(messages.makingBars.analysis)).not.toHaveAttribute("aria-valuemax");
    expect(bar(messages.makingBars.analysis)).not.toHaveAttribute("aria-valuenow");
    expect(bar(messages.makingBars.generate)).toHaveAttribute("aria-valuetext", messages.makingNotYet);
    // The estimate line's parts joined by ·, and without an estimate yet, the rest alone.
    expect(screen.getByText(`${messages.makingThen}·${messages.makingKeepOpen}`)).toBeInTheDocument();
    expect(screen.queryByText(/约\d+分钟/)).toBeNull();

    // Uploaded and analysed: arranging has not started, the server estimates a minute.
    fake.step(id);
    await waitFor(() => expect(bar(messages.makingBars.upload)).toHaveAttribute("aria-valuetext", "1 / 1"));
    expect(bar(messages.makingBars.analysis)).toHaveAttribute("aria-valuetext", "1 / 1");
    expect(bar(messages.makingBars.generate)).toHaveAttribute("aria-valuetext", messages.makingNotYet);
    expect(
      screen.getByText(`${messages.makingMinutes(1)}·${messages.makingThen}·${messages.makingKeepOpen}`),
    ).toBeInTheDocument();

    // Arranging: the server's percent, shown as it is.
    fake.step(id);
    await waitFor(() => expect(bar(messages.makingBars.generate)).toHaveAttribute("aria-valuetext", "50%"));
    expect(bar(messages.makingBars.generate)).toHaveAttribute("aria-valuenow", "50");

    // Made: the page turns to the film by itself and says so.
    fake.step(id);
    expect(await screen.findByText(messages.generated)).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: messages.shot(1) })).toBeInTheDocument();
    expect(screen.queryByRole("progressbar", { name: messages.makingBars.upload })).toBeNull();
  });

  it("says why automatic upload resume is waiting for another work's upload slot (M4-5)", async () => {
    const id = generating("resume");
    vi.spyOn(venusUpload, "getSnapshot").mockReturnValue({ [id]: { files: 1, given: 0, missing: 0 } });
    await open(id);
    await screen.findByRole("progressbar", { name: messages.makingBars.upload });
    fake.interrupt(id);
    const other = generating("occupies-slot");

    expect(await screen.findByText(messages.uploadBusy)).toBeInTheDocument();
    expect(bar(messages.makingBars.upload)).toHaveAttribute("aria-valuetext", "0 / 1");
    fake.interrupt(other);
    await waitFor(() => expect(screen.queryByText(messages.uploadBusy)).not.toBeInTheDocument());
  });

  it("uses the server's planning stage and shows percentages only once filling starts", async () => {
    const id = generating("planning");
    fake.step(id);
    const progress = fake.project(id).progress;
    progress.stage = "waiting_vnas";
    await open(id);
    expect(await screen.findByText(/正在等待 VNAS/)).toBeInTheDocument();
    expect(bar(messages.makingBars.generate)).toHaveAttribute("aria-valuetext", messages.makingNotYet);
    progress.stage = "picking";
    expect(await screen.findByText(/正在挑选画面/)).toBeInTheDocument();
    expect(bar(messages.makingBars.generate)).toHaveAttribute("aria-valuetext", messages.makingNotYet);
    progress.stage = "planning";
    expect(await screen.findByText(/正在排片/)).toBeInTheDocument();
    expect(bar(messages.makingBars.generate)).toHaveAttribute("aria-valuetext", messages.makingNotYet);
    progress.stage = "arranging";
    progress.percent = 50;
    expect(await screen.findByText(/正在拼接成片/)).toBeInTheDocument();
    expect(bar(messages.makingBars.generate)).toHaveAttribute("aria-valuetext", "50%");
  });

  it("tells about few assets once after a film is ready", async () => {
    const id = generating("few");
    await open(id);
    fake.step(id);
    fake.step(id);
    fake.step(id);
    fake.project(id).progress.fewAssets = true;
    expect(await screen.findByText(messages.fewAssets)).toBeInTheDocument();
    expect(screen.getAllByText(messages.fewAssets)).toHaveLength(1);
    expect(localStorage.getItem("videocut-told")).toContain(`fewAssets:${id}`);
  });

  it("tells once why a film is shorter than asked for", async () => {
    for (const [name, progress, said, unsaid] of [
      ["shorter", { shortened: true }, messages.shortened, messages.fewGoodPictures],
      ["shortest", { shortened: true, fewGoodPictures: true }, messages.fewGoodPictures, messages.shortened],
    ] as const) {
      const id = generating(name);
      const { unmount } = await open(id);
      fake.step(id);
      fake.step(id);
      fake.step(id);
      Object.assign(fake.project(id).progress, progress);
      expect(await screen.findByText(said)).toBeInTheDocument();
      expect(screen.getAllByText(said)).toHaveLength(1);
      expect(screen.queryByText(unsaid)).toBeNull();
      unmount();
    }
  });

  it("rounds the estimate up, and says 比预计慢 once the server says it runs late", async () => {
    const id = generating("b");
    fake.step(id);
    fake.project(id).progress.remainingSeconds = 61;
    await open(id);
    expect(await screen.findByText(new RegExp(`^${messages.makingMinutes(2)}·`))).toBeInTheDocument();
    expect(messages.makingMinutes(2)).toBe("约2分钟");
    fake.project(id).progress.slow = true;
    expect(
      await screen.findByText(`${messages.slow}·${messages.makingThen}·${messages.makingKeepOpen}`),
    ).toBeInTheDocument();
    expect(screen.queryByText(new RegExp(messages.makingMinutes(2)))).toBeNull();
  });

  it("counts analysis of the files uploaded, not of all chosen", async () => {
    const id = generating("m");
    Object.assign(fake.project(id).progress, { files: 3, uploaded: 2, analysed: 1 });
    await open(id);
    await screen.findByRole("progressbar", { name: messages.makingBars.upload });
    expect(bar(messages.makingBars.upload)).toHaveAttribute("aria-valuetext", "2 / 3");
    expect(bar(messages.makingBars.analysis)).toHaveAttribute("aria-valuetext", "1 / 2");
    expect(bar(messages.makingBars.analysis)).toHaveAttribute("aria-valuemax", "2");
    expect(bar(messages.makingBars.analysis)).toHaveAttribute("aria-valuenow", "1");
  });

  it("says 排队中 in the estimate line while another project generates, and goes on once it is done", async () => {
    const first = generating("c", "first.mp4");
    fake.step(first);
    const queued = generating("d", "second.mp4");
    fake.step(queued);
    expect(fake.project(queued).state).toBe("queued");
    await open(queued);
    expect(await screen.findByText(messages.queued)).toBeInTheDocument();
    // The bars go on as they are; only the estimate line is replaced.
    expect(bar(messages.makingBars.upload)).toHaveAttribute("aria-valuetext", "1 / 1");
    expect(screen.queryByText(new RegExp(messages.makingThen))).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();

    fake.step(first);
    fake.step(first);
    fake.step(queued);
    await waitFor(() => expect(screen.queryByText(messages.queued)).toBeNull());
    expect(screen.getByText(new RegExp(messages.makingThen))).toBeInTheDocument();
  });

  it("says nothing of an upload this tab stopped: the prepare page does, once the server interrupts it", async () => {
    const id = generating("e");
    const stopped = { [id]: { files: 1, given: 0, missing: 0, failure: { message: "refused" }, stopped: true } };
    vi.spyOn(venusUpload, "getSnapshot").mockReturnValue(stopped);
    await open(id);
    await screen.findByRole("progressbar", { name: messages.makingBars.upload });
    expect(screen.queryByText(/上传中断/)).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
    // Nor that it is uploading: the count stays, nothing turns (#963 review).
    expect(screen.queryByText(messages.makingNow.uploading(1, 1))).toBeNull();
  });
});

describe("配乐不可用 after generating (PRD v0.5 3.4)", () => {
  it("says which song replaced the imported one under the estimate, and 生成设置 shows that song", async () => {
    const id = fake.create("g", [file("g.mp4")]).project.id;
    fake.settings(id, { builtinSong: "builtin:home" });
    fake.chooseSong(id, { source: "imported", id: "song:mine", title: "我的歌.mp3", duration: 120 });
    fake.generate(id, "g:g");
    await open(id);
    await screen.findByRole("progressbar", { name: messages.makingBars.upload });
    expect(row(messages.makingSettings.song)).toHaveTextContent("我的歌.mp3");

    fake.songUnusable(id);
    expect(await screen.findByText(messages.songReplaced("回家"))).toBeInTheDocument();
    await waitFor(() => expect(row(messages.makingSettings.song)).toHaveTextContent("回家"));
    // It goes on: no failure, nothing to press.
    expect(screen.queryByText(messages.status.failed)).toBeNull();
    expect(screen.queryByRole("button", { name: messages.retry })).toBeNull();
  });
});

describe("生成失败 (M5-3)", () => {
  it("says why, retries without a limit, and from the third failure says to contact us", async () => {
    const id = generating("h");
    fake.step(id);
    fake.fail(id, "generate", "busy");
    await open(id);
    expect(await screen.findByText(messages.makingFailed(messages.failure.busy))).toBeInTheDocument();
    expect(screen.getByText(messages.status.failed)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: messages.backToPrepare })).toBeEnabled();
    expect(screen.queryByRole("progressbar", { name: messages.makingBars.upload })).toBeNull();
    // The tracks stay the song's empty parts: no shot track.
    expect(screen.getByText(messages.shotsAfterGenerating)).toBeInTheDocument();
    // Its place says no PRD number (#952 P2-6).
    expect(screen.getByRole("region", { name: messages.shotTrack })).toHaveTextContent(messages.shotsAfterGenerating);
    expect(screen.queryByText("M6-2")).toBeNull();
    expect(screen.queryByText(messages.tooManyRetries)).toBeNull();

    // 重试: back to generating, nothing uploaded again.
    await userEvent.click(screen.getByRole("button", { name: messages.retry }));
    expect(await screen.findByText(messages.status.generating)).toBeInTheDocument();
    expect(bar(messages.makingBars.upload)).toHaveAttribute("aria-valuetext", "1 / 1");
    expect(fake.project(id).state).toBe("generating");

    // Planning failure has its own reason and can still be retried.
    fake.fail(id, "generate", "planning_failed");
    expect(await screen.findByText(messages.makingFailed(messages.failure.planning_failed))).toBeInTheDocument();
    expect(screen.queryByText(messages.tooManyRetries)).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: messages.retry }));
    await screen.findByText(messages.status.generating);

    // The third: 多次失败, and 重试 still there.
    fake.fail(id, "analysis", "corrupt_file");
    expect(await screen.findByText(messages.makingFailed(messages.failure.corrupt_file))).toBeInTheDocument();
    expect(await screen.findByText(messages.tooManyRetries)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: messages.retry }));
    await screen.findByText(messages.status.generating);
    expect(fake.project(id).state).toBe("generating");
  });

  // #952 P0-9: DeepSeek refused VNAS's key; the project failed at once and says who mends it.
  it("says an administrator checks VNAS's key when DeepSeek refused it", async () => {
    const id = generating("k");
    fake.step(id);
    fake.fail(id, "generate", "service_down", "vnas_key_refused");
    await open(id);
    // Its reason is the key, not 服务中断 (#952 b).
    expect(await screen.findByText(messages.makingFailed("VNAS 密钥无效"))).toBeInTheDocument();
    expect(screen.queryByText(messages.makingFailed(messages.failure.service_down))).toBeNull();
    expect(screen.getByText(messages.failureCause.vnas_key_refused)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: messages.retry })).toBeInTheDocument();
  });

  it("can retry 素材不足 and return to editable preparation with uploaded files", async () => {
    const id = generating("l");
    fake.step(id);
    fake.fail(id, "generate", "too_few_assets");
    await open(id);
    expect(await screen.findByText(messages.makingFailed(messages.failure.too_few_assets))).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: messages.retry }));
    await screen.findByText(messages.status.generating);
    fake.fail(id, "generate", "too_few_assets");
    await userEvent.click(await screen.findByRole("button", { name: messages.backToPrepare }));
    const start = await screen.findByRole("button", { name: messages.startGenerating });
    expect(start).toBeEnabled();
    await userEvent.click(screen.getByRole("radio", { name: /竖屏/ }));
    await waitFor(() => expect(fake.project(id).settings.aspect).toBe("9:16"));
    await userEvent.click(start);
    await screen.findByText(messages.status.generating);
    expect(fake.project(id).progress.uploaded).toBe(1);
    expect(venusUpload.start).not.toHaveBeenCalled();
  });

  it("saves a pending selection change before starting again from preparation", async () => {
    const id = fake.create("select-again", [file("one.mp4"), file("two.mp4")]).project.id;
    fake.generate(id, "select-again:g");
    fake.step(id);
    fake.fail(id, "generate", "too_few_assets");
    let releaseSelection = () => {};
    let selectionReceived = false;
    server.use(
      http.patch("/api/v1/videocut/projects/{projectId}/selection", async () => {
        await new Promise<void>((resolve) => {
          releaseSelection = resolve;
          selectionReceived = true;
        });
        return undefined;
      }),
    );
    const startAgain = vi.spyOn(fake, "generate");
    await open(id);
    await userEvent.click(await screen.findByRole("button", { name: messages.backToPrepare }));
    await userEvent.click(await screen.findByRole("checkbox", { name: "勾选 two.mp4" }));
    await waitFor(() => expect(selectionReceived).toBe(true));
    try {
      await userEvent.click(screen.getByRole("button", { name: messages.startGenerating }));
      expect(fake.project(id).state).toBe("pending");
      expect(startAgain).not.toHaveBeenCalled();
    } finally {
      releaseSelection();
    }
    await screen.findByText(messages.status.generating);
    expect(fake.project(id).files.find((file) => file.name === "two.mp4")?.selected).toBe(false);
    expect(fake.project(id).progress.files).toBe(1);
  });
  // No upload failure: an upload that cannot go on is upload_interrupted
  // (PRD 3.3, #852), said in its place in 生成中 above.
});

describe("生成设置 (M5-2)", () => {
  it("shows the five settings read only, and that they cannot change", async () => {
    const id = fake.create("j", [file("j1.mp4"), file("j2.mp4")]).project.id;
    fake.settings(id, { style: "custom", styleText: "海边日落的慢镜头，配合音乐节奏切换画面" });
    fake.generate(id, "j:g");
    await open(id);
    await screen.findByRole("progressbar", { name: messages.makingBars.upload });
    const song = catalog.songs.find((s) => s.id === catalog.defaults.song);
    expect(row(messages.makingSettings.song)).toHaveTextContent(`${song?.title}· 1:36`);
    // The names come from the catalog, read once.
    await waitFor(() => expect(row(messages.makingSettings.aspect)).toHaveTextContent("横屏 16:9"));
    expect(row(messages.makingSettings.length)).toHaveTextContent(messages.makingSettings.filmLength("0:30"));
    // The greyed transport row has the same length after the time (the
    // prototype's .is-wait); inert, so out of the accessibility tree.
    const transport = screen.getByRole("group", { name: messages.transport, hidden: true });
    expect(transport).toHaveTextContent("0:00.0 / 0:30");
    expect(row(messages.makingSettings.style)).toHaveTextContent("自定义：海边日落的慢镜头，配合音…");
    expect(row(messages.makingSettings.files)).toHaveTextContent("2段");
    expect(within(settings()).getByText(messages.makingSettings.note)).toBeInTheDocument();
    expect(within(settings()).queryByRole("button")).toBeNull();
    expect(within(settings()).queryByRole("textbox")).toBeNull();
    // No 助手 or 分镜 while the film is made.
    expect(screen.queryByRole("tab")).toBeNull();
  });

  it("shows a preset with the member's first 12 characters after it, uncut emoji included", async () => {
    const id = fake.create("n", [file("n.mp4")]).project.id;
    // Chosen while 人物优先 was open (用户 12-30).
    Object.assign(fake.project(id).settings, { style: "people", styleText: "先风景后人物" });
    fake.generate(id, "n:g");
    await open(id);
    await screen.findByRole("progressbar", { name: messages.makingBars.upload });
    await waitFor(() => expect(row(messages.makingSettings.style)).toHaveTextContent(/^人物优先 · 先风景后人物$/));

    // Longer: cut after 12 characters, an emoji counting as one.
    // The fake refuses settings once generating: the server's snapshot changes here only.
    fake.project(id).settings.styleText = "🌅海边日落的慢镜头，配合音乐节奏切换画面";
    await waitFor(() =>
      expect(row(messages.makingSettings.style)).toHaveTextContent(/^人物优先 · 🌅海边日落的慢镜头，配合…$/),
    );
  });

  it("shows a preset alone when the member wrote nothing", async () => {
    const id = fake.create("o", [file("o.mp4")]).project.id;
    Object.assign(fake.project(id).settings, { style: "scenery", styleText: "  " });
    fake.generate(id, "o:g");
    await open(id);
    await screen.findByRole("progressbar", { name: messages.makingBars.upload });
    await waitFor(() => expect(row(messages.makingSettings.style)).toHaveTextContent(/^风景优先$/));
  });

  it("shows a custom style with no words as 智能推荐", async () => {
    const id = fake.create("k", [file("k.mp4")]).project.id;
    fake.settings(id, { style: "custom" });
    fake.generate(id, "k:g");
    await open(id);
    await screen.findByRole("progressbar", { name: messages.makingBars.upload });
    await waitFor(() => expect(row(messages.makingSettings.style)).toHaveTextContent("智能推荐"));
  });
});

// Each step says how far it is (the user's ask of 12-08): a spinner while it
// runs, analysis alongside the upload, and the line under the bars says
// what is happening now.
describe("the steps' stages", () => {
  const progress = (files: number, uploaded: number, analysed: number, percent?: number) => ({
    files,
    uploaded,
    analysed,
    skipped: 0,
    slow: false,
    ...(percent === undefined ? {} : { percent }),
  });

  it("runs the upload and the analysis together, then planning, then arranging", async () => {
    const { stagesOf } = await import("./Making");
    expect(stagesOf(progress(3, 1, 0))).toEqual({ upload: "running", analysis: "running", generate: "waiting" });
    expect(stagesOf(progress(3, 1, 1))).toEqual({ upload: "running", analysis: "waiting", generate: "waiting" });
    expect(stagesOf(progress(3, 3, 2))).toEqual({ upload: "done", analysis: "running", generate: "waiting" });
    expect(stagesOf(progress(3, 3, 3))).toEqual({ upload: "done", analysis: "done", generate: "running" });
    expect(stagesOf(progress(3, 3, 3, 100))).toEqual({ upload: "done", analysis: "done", generate: "done" });
    // This tab no longer uploading (left, cancelled): the count stays, the
    // upload does not turn (#963 review).
    expect(stagesOf(progress(3, 1, 0), false)).toEqual({ upload: "waiting", analysis: "running", generate: "waiting" });
    expect(stagesOf(progress(3, 3, 2), false)).toEqual({ upload: "done", analysis: "running", generate: "waiting" });
  });

  it("says which file is uploading on the page, while this tab uploads it", async () => {
    const id = generating("now");
    vi.spyOn(venusUpload, "getSnapshot").mockReturnValue({ [id]: { files: 1, given: 0, missing: 0 } });
    await open(id);
    expect(await screen.findByText(messages.makingNow.uploading(1, 1))).toBeInTheDocument();
  });
});
