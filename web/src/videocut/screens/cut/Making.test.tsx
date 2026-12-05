import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { http, server } from "../../../test/server";
import { venusUpload } from "../../app/venusUpload";
import { catalog, VenusFake } from "../../mocks/fake";
import { videocutHandlers } from "../../mocks/handlers";
import { messages } from "../../ui/messages";
import { VideoCutPanel } from "../../VideoCutPanel";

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
  vi.spyOn(venusUpload, "ensure").mockImplementation(() => undefined);
});

afterEach(() => vi.restoreAllMocks());

// generating makes a project and asks for its film: it is uploading.
function generating(key: string, name = `${key}.mp4`) {
  const id = fake.create(key, [file(name)]).project.id;
  fake.generate(id, `${key}:g`);
  return id;
}

async function open(id: string) {
  render(<VideoCutPanel poll={30} />);
  await userEvent.click(await screen.findByRole("button", { name: fake.project(id).name }));
}

const bar = (name: string) => screen.getByRole("progressbar", { name });

// The prototype's button, hidden for now (建树 12-04, #852 J5): its words are no
// longer in messages, so the test names it.
const BACK_TO_PREPARE = "回准备页";
const settings = () => screen.getByRole("region", { name: messages.makingInspector });
const row = (name: string) => within(settings()).getByText(name).nextElementSibling as HTMLElement;

describe("生成中 (M5-1)", () => {
  it("walks 上传 → 分析 → 生成 → 已完成: — until arranging starts, the estimate, then the film", async () => {
    const id = generating("a");
    await open(id);
    // Uploading: nothing counted yet, no estimate, generate —.
    expect(await screen.findByText(messages.status.generating)).toBeInTheDocument();
    expect(bar(messages.makingBars.upload)).toHaveAttribute("aria-valuetext", "0 / 1");
    expect(bar(messages.makingBars.analysis)).toHaveAttribute("aria-valuetext", "0 / 1");
    expect(bar(messages.makingBars.generate)).toHaveAttribute("aria-valuetext", messages.makingNotYet);
    expect(screen.getByText(messages.makingThen)).toBeInTheDocument();
    expect(screen.getByText(messages.makingKeepOpen)).toBeInTheDocument();
    expect(screen.queryByText(/^约 \d+ 分钟$/)).toBeNull();

    // Uploaded and analysed: arranging has not started, the server estimates a minute.
    fake.step(id);
    await waitFor(() => expect(bar(messages.makingBars.upload)).toHaveAttribute("aria-valuetext", "1 / 1"));
    expect(bar(messages.makingBars.analysis)).toHaveAttribute("aria-valuetext", "1 / 1");
    expect(bar(messages.makingBars.generate)).toHaveAttribute("aria-valuetext", messages.makingNotYet);
    expect(screen.getByText(messages.makingMinutes(1))).toBeInTheDocument();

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

  it("rounds the estimate up, and says 比预计慢 once the server says it runs late", async () => {
    const id = generating("b");
    fake.step(id);
    fake.project(id).progress.remainingSeconds = 61;
    await open(id);
    expect(await screen.findByText(messages.makingMinutes(2))).toBeInTheDocument();
    fake.project(id).progress.slow = true;
    expect(await screen.findByText(messages.slow)).toBeInTheDocument();
    expect(screen.queryByText(messages.makingMinutes(2))).toBeNull();
    expect(screen.getByText(messages.makingThen)).toBeInTheDocument();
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
    expect(screen.queryByText(messages.makingThen)).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();

    fake.step(first);
    fake.step(first);
    fake.step(queued);
    await waitFor(() => expect(screen.queryByText(messages.queued)).toBeNull());
    expect(screen.getByText(messages.makingThen)).toBeInTheDocument();
  });

  it("says 上传中断 in its place, not a banner, once this tab's upload stopped on a failure", async () => {
    const id = generating("e");
    const stopped = { [id]: { files: 1, given: 0, missing: 0, failure: "refused", stopped: true } };
    vi.spyOn(venusUpload, "getSnapshot").mockReturnValue(stopped);
    await open(id);
    const line = await screen.findByText(messages.uploadInterrupted);
    expect(line).toHaveAttribute("role", "status");
    // In the 生成中 view, under the bars; the banners say nothing of it.
    expect(line.parentElement).toContainElement(bar(messages.makingBars.upload));
    expect(screen.getAllByText(messages.uploadInterrupted)).toHaveLength(1);
  });

  it("says nothing of the upload while it goes on", async () => {
    const id = generating("f");
    vi.spyOn(venusUpload, "getSnapshot").mockReturnValue({ [id]: { files: 1, given: 0, missing: 0 } });
    await open(id);
    await screen.findByRole("progressbar", { name: messages.makingBars.upload });
    expect(screen.queryByText(messages.uploadInterrupted)).toBeNull();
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
    // No 回准备页 for any reason until the shell has a way there (建树 12-04, #852 J5).
    expect(screen.queryByRole("button", { name: BACK_TO_PREPARE })).toBeNull();
    expect(screen.queryByRole("progressbar", { name: messages.makingBars.upload })).toBeNull();
    // The tracks stay the song's empty parts: no shot track.
    expect(screen.getByText(messages.shotsAfterGenerating)).toBeInTheDocument();
    expect(screen.queryByText(messages.tooManyRetries)).toBeNull();

    // 重试: back to generating, nothing uploaded again.
    await userEvent.click(screen.getByRole("button", { name: messages.retry }));
    expect(await screen.findByText(messages.status.generating)).toBeInTheDocument();
    expect(bar(messages.makingBars.upload)).toHaveAttribute("aria-valuetext", "1 / 1");
    expect(fake.project(id).state).toBe("generating");

    // The second failure: still no word of contacting us.
    fake.fail(id, "generate", "service_down");
    expect(await screen.findByText(messages.makingFailed(messages.failure.service_down))).toBeInTheDocument();
    expect(screen.queryByText(messages.tooManyRetries)).toBeNull();
    expect(screen.queryByRole("button", { name: BACK_TO_PREPARE })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: messages.retry }));
    await screen.findByText(messages.status.generating);

    // The third: 多次失败, and 重试 still there.
    fake.fail(id, "analysis", "corrupt_file");
    expect(await screen.findByText(messages.makingFailed(messages.failure.corrupt_file))).toBeInTheDocument();
    expect(await screen.findByText(messages.tooManyRetries)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: BACK_TO_PREPARE })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: messages.retry }));
    await screen.findByText(messages.status.generating);
    expect(fake.project(id).state).toBe("generating");
  });

  it("offers no 重试 for 素材不足, and says to make a new project with more files", async () => {
    const id = generating("l");
    fake.step(id);
    // The third failure: still no word of contacting us, there being nothing to retry.
    for (let i = 0; i < 2; i++) {
      fake.fail(id, "generate", "busy");
      fake.retry(id);
    }
    fake.fail(id, "generate", "too_few_assets");
    expect(fake.project(id).failure?.retries).toBe(2);
    await open(id);
    expect(await screen.findByText(messages.tooFewAssets)).toBeInTheDocument();
    expect(screen.getByText(messages.status.failed)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: messages.retry })).toBeNull();
    // Nothing to press at all: no 回准备页 either (#852 J5).
    expect(screen.queryByRole("button", { name: BACK_TO_PREPARE })).toBeNull();
    expect(screen.queryByText(messages.makingFailed(messages.failure.too_few_assets))).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(screen.queryByText(messages.tooManyRetries)).toBeNull();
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
    expect(row(messages.makingSettings.style)).toHaveTextContent("自定义：海边日落的慢镜头，配合音…");
    expect(row(messages.makingSettings.files)).toHaveTextContent("2段");
    expect(within(settings()).getByText(messages.makingSettings.note)).toBeInTheDocument();
    expect(within(settings()).queryByRole("button")).toBeNull();
    expect(within(settings()).queryByRole("textbox")).toBeNull();
    // No 助手 or 分镜 while the film is made.
    expect(screen.queryByRole("tab")).toBeNull();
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
