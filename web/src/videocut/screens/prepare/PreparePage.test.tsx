import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { http, server } from "../../../test/server";
import type { Project } from "../../api/client";
import { photoAlbum } from "../../app/album";
import { localImport } from "../../app/localImport";
import { venusUpload } from "../../app/venusUpload";
import { VenusFake } from "../../mocks/fake";
import { videocutHandlers } from "../../mocks/handlers";
import { VideoCutPanel } from "../../VideoCutPanel";

// The browser's reading stands in here: jsdom decodes no video. A file
// with "bad" in its name cannot be read while broken; a held one waits.
const reading = vi.hoisted(() => ({
  broken: new Set<string>(),
  held: new Set<string>(),
  waiting: [] as (() => void)[],
}));
vi.mock("../../lib/localRead", async (actual) => ({
  ...(await actual<typeof import("../../lib/localRead")>()),
  readMetadata: async (file: File) => {
    if (reading.held.has(file.name)) await new Promise<void>((go) => reading.waiting.push(go));
    if (reading.broken.has(file.name)) throw new Error("not a video");
    const portrait = file.name.startsWith("v");
    const day = file.name.includes("2") ? "03" : "02";
    return {
      duration: 8,
      width: portrait ? 1080 : 1920,
      height: portrait ? 1920 : 1080,
      takenAt: `2026-11-${day}T20:00:00+08:00`,
    };
  },
  readFirstFrame: async () => new Blob(["jpeg"], { type: "image/jpeg" }),
}));

// The picker opens with chooseFiles; here it hands over chosen.
const picked = vi.hoisted(() => ({ files: [] as File[] }));
vi.mock("../../../lib/pickedFiles", async (actual) => ({
  ...(await actual<typeof import("../../../lib/pickedFiles")>()),
  chooseFiles: (_options: unknown, onChosen: (files: File[]) => void) => onChosen(picked.files),
}));

// The photo library stands in for the upload that resume starts: it has
// none of the files and holds every upload.
vi.mock("../../app/album", () => ({
  photoAlbum: {
    known: async (files: File[]) => files.map(() => undefined),
    upload: (files: File[]) => files.map(() => new Promise<string>(() => undefined)),
    cancel: () => undefined,
    detach: () => undefined,
  },
  heldUpload: () => undefined,
}));

const modified = Date.parse("2026-11-20T08:00:00Z");
const video = (name: string) => new File([new Uint8Array(10)], name, { lastModified: modified });
// listed is a file the server already has read, as VenusFake.create takes it.
const listed = (name: string, takenAt = "2026-11-02T20:00:00+08:00") => ({
  name,
  size: 10,
  modifiedAt: new Date(modified).toISOString(),
  read: true,
  duration: 8,
  width: 1920,
  height: 1080,
  takenAt,
});

let fake: VenusFake;
beforeEach(() => {
  fake = new VenusFake({ advanceOnRead: false });
  server.use(...videocutHandlers(fake, http));
  venusUpload.setAlbum(photoAlbum);
});

afterEach(() => {
  venusUpload.clear();
  vi.restoreAllMocks();
  localImport.clear();
  reading.broken.clear();
  reading.held.clear();
  reading.waiting.length = 0;
  vi.useRealTimers();
});

// prepare makes a project of files through the start page's list, as 下一步
// does, and opens its prepare page.
async function prepare(names: string[], poll = 30): Promise<Project> {
  await localImport.addToPanel(names.map(video));
  await waitFor(() =>
    expect(localImport.getSnapshot().entries.some((e) => e.state === "read" || e.state === "failed")).toBe(true),
  );
  const project = await localImport.create();
  await openWork(project, poll);
  return project;
}

// openDraft is a pending work made in another tab, or before a reload: the
// NAS has its files read, this tab has none of them.
function openDraft(names: string[]): Project {
  return fake.create(`create:${names.join()}`, names.map((name) => listed(name))).project;
}

// openWork opens project's prepare page from the start page's 作品 and
// answers its 按天概览.
async function openWork(project: Project, poll = 30) {
  render(<VideoCutPanel poll={poll} />);
  await userEvent.click(await screen.findByRole("button", { name: project.name }));
  return within(await screen.findByRole("region", { name: "按天概览" }));
}

const frames = () => [...screen.getByRole("region", { name: "按天概览" }).querySelectorAll("img")];
const start = () => screen.getByRole("button", { name: "开始生成" });
const box = (name: string) => screen.getByRole("checkbox", { name: `勾选 ${name}` });
const star = (name: string) => screen.getByRole("button", { name: `星标 ${name}` });

function occupyUploadSlot() {
  const { project } = fake.create("create:other", [listed("other.mov", "2026-11-04T20:00:00+08:00")]);
  fake.generate(project.id, "generate:other");
  return project.id;
}

describe("the prepare page's files", () => {
  it("blocks start while another work uploads and unblocks after release", async () => {
    const other = occupyUploadSlot();
    await prepare(["a.mov"]);
    expect(await screen.findByText("有作品正在上传，传完再试")).toBeInTheDocument();
    expect(start()).toBeDisabled();

    fake.interrupt(other);
    await waitFor(() => expect(start()).toBeEnabled());
    expect(screen.queryByText("有作品正在上传，传完再试")).toBeNull();
  });

  it("blocks immediately after an upload slot conflict between polls", async () => {
    await prepare(["a.mov"], 100_000);
    expect(start()).toBeEnabled();
    occupyUploadSlot();
    await userEvent.click(start());

    await waitFor(() => expect(start()).toBeDisabled());
    expect(screen.getAllByText("有作品正在上传，传完再试")).not.toHaveLength(0);
    expect(screen.getByRole("region", { name: "按天概览" })).toBeInTheDocument();
  });

  it("waits to resume while another work holds the upload slot", async () => {
    const project = await prepare(["a.mov"]);
    fake.generate(project.id, "generate:a");
    fake.interrupt(project.id);
    const other = occupyUploadSlot();

    const resume = await screen.findByRole("button", { name: "继续上传" });
    expect(resume).toBeDisabled();
    expect(screen.getByText("有作品正在上传，传完再试")).toBeInTheDocument();
    fake.interrupt(other);
    await waitFor(() => expect(resume).toBeEnabled());
    await userEvent.click(resume);
    await waitFor(() => expect(fake.project(project.id).state).toBe("uploading"));
    venusUpload.stop(project.id);
  });

  it("keeps 开始生成 off until every file is read (导入没读完不能生成)", async () => {
    reading.held.add("b.mov");
    await prepare(["a.mov", "b.mov"]);
    expect(start()).toBeDisabled();
    expect(screen.getByText(/导入1\/2/)).toBeInTheDocument();
    for (const go of reading.waiting.splice(0)) go();
    expect(await screen.findByText("导入完成·2段")).toBeInTheDocument();
    await waitFor(() => expect(start()).toBeEnabled());
  });

  it("deselects files it could not read, and selects one again once a retry reads it (读取失败后重试)", async () => {
    reading.broken.add("bad-1.mov");
    reading.broken.add("bad-2.mov");
    await prepare(["a.mov", "bad-1.mov", "bad-2.mov"]);
    await screen.findByText("2段导入失败");
    expect(box("bad-1.mov")).not.toBeChecked();
    expect(box("bad-1.mov")).toBeDisabled();
    expect(star("bad-1.mov")).toBeDisabled();
    // The others go on: 开始生成 is open without them.
    expect(start()).toBeEnabled();
    reading.broken.delete("bad-1.mov");
    // 重试 on the line under the top bar reads every failed file again.
    await userEvent.click(
      within(screen.getByText("2段导入失败").parentElement as HTMLElement).getByRole("button", { name: "重试" }),
    );
    // One toast for the files read again in vain (PRD A.3, #952 P2-2).
    expect(await screen.findByText("重试失败的1段")).toBeInTheDocument();
    await waitFor(() => expect(box("bad-1.mov")).toBeChecked());
    expect(box("bad-2.mov")).not.toBeChecked();
    expect(screen.queryByText(/无法读取/)).toBeNull();
  });

  it("says to select one file when every selected one failed (勾选的段全部读取失败)", async () => {
    reading.broken.add("bad-1.mov");
    await prepare(["bad-1.mov"]);
    await screen.findByText("1段导入失败");
    expect(await screen.findByText("至少勾选1段")).toBeInTheDocument();
    expect(start()).toBeDisabled();
  });

  // #952 P2-3: the last file selected cannot be left out, alone or with its day.
  it("keeps the last file selected, and says 至少保留1段 (PRD A.3)", async () => {
    const project = await prepare(["a.mov", "b.mov"]);
    await waitFor(() => expect(box("b.mov")).toBeChecked());
    await userEvent.click(box("a.mov"));
    await waitFor(() => expect(fake.project(project.id).files[0].selected).toBe(false));
    await userEvent.click(box("b.mov"));
    expect(await screen.findByText("至少保留1段")).toBeInTheDocument();
    expect(box("b.mov")).toBeChecked();
    expect(fake.project(project.id).files[1].selected).toBe(true);
    expect(start()).toBeEnabled();
  });

  it("keeps the last day selected, and says 至少保留1段 (PRD A.3)", async () => {
    const project = await prepare(["a.mov", "b.mov"]);
    await waitFor(() => expect(box("b.mov")).toBeChecked());
    // Both are of 11-02: the whole day is every file selected.
    await userEvent.click(screen.getByRole("checkbox", { name: /^勾选 11-02/ }));
    expect(await screen.findByText("至少保留1段")).toBeInTheDocument();
    expect(box("a.mov")).toBeChecked();
    expect(box("b.mov")).toBeChecked();
    expect(fake.project(project.id).files.every((file) => file.selected)).toBe(true);
    expect(start()).toBeEnabled();
  });

  it("selects a file it stars, and refuses a sixth star (星标自动勾选与上限)", async () => {
    const names = ["a.mov", "b.mov", "c.mov", "d.mov", "e.mov", "f.mov", "g.mov"];
    await prepare(names);
    await waitFor(() => expect(box("g.mov")).toBeChecked());
    await userEvent.click(box("e.mov"));
    await waitFor(() => expect(box("e.mov")).not.toBeChecked());
    for (const name of ["a.mov", "b.mov", "c.mov", "d.mov"]) {
      await userEvent.click(star(name));
      await waitFor(() => expect(star(name)).toHaveAttribute("aria-pressed", "true"));
    }
    await userEvent.click(star("e.mov"));
    await waitFor(() => expect(star("e.mov")).toHaveAttribute("aria-pressed", "true"));
    expect(box("e.mov")).toBeChecked();
    await userEvent.click(star("f.mov"));
    expect(await screen.findByText("最多星标5段")).toBeInTheDocument();
    expect(star("f.mov")).toHaveAttribute("aria-pressed", "false");
  });

  // #952 P2-1.
  it("says what a star does, and when it goes (PRD A.3)", async () => {
    await prepare(["a.mov", "b.mov"]);
    await waitFor(() => expect(box("a.mov")).toBeChecked());
    await userEvent.click(star("a.mov"));
    expect(await screen.findByText("已星标，生成时一定保留（1/5）")).toBeInTheDocument();
    await userEvent.click(star("b.mov"));
    expect(await screen.findByText("已星标，生成时一定保留（2/5）")).toBeInTheDocument();
    await userEvent.click(star("a.mov"));
    expect(await screen.findByText("已取消星标")).toBeInTheDocument();
    expect(star("a.mov")).toHaveAttribute("aria-pressed", "false");
  });

  // #980 review: N is the stars as saved, for two clicked before the first
  // is answered too.
  it("counts the stars as saved when two are clicked before the first is answered", async () => {
    await prepare(["a.mov", "b.mov"]);
    await waitFor(() => expect(box("a.mov")).toBeChecked());
    const held: (() => void)[] = [];
    server.use(
      http.patch("/api/v1/videocut/projects/{projectId}/selection", async () => {
        await new Promise<void>((go) => held.push(go));
        return undefined;
      }),
    );
    await userEvent.click(star("a.mov"));
    await userEvent.click(star("b.mov"));
    await waitFor(() => expect(held).toHaveLength(1));
    held.shift()?.();
    expect(await screen.findByText("已星标，生成时一定保留（1/5）")).toBeInTheDocument();
    await waitFor(() => expect(held).toHaveLength(1));
    held.shift()?.();
    expect(await screen.findByText("已星标，生成时一定保留（2/5）")).toBeInTheDocument();
  });

  it("unstars a starred file left out", async () => {
    await prepare(["a.mov", "b.mov"]);
    await waitFor(() => expect(box("a.mov")).toBeChecked());
    await userEvent.click(star("a.mov"));
    await waitFor(() => expect(star("a.mov")).toHaveAttribute("aria-pressed", "true"));
    await userEvent.click(box("a.mov"));
    await waitFor(() => expect(box("a.mov")).not.toBeChecked());
    expect(star("a.mov")).toHaveAttribute("aria-pressed", "false");
  });

  it("moves the preview's line only while there is a picture (Chrome 解不出 HEVC 时进度线不走)", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockReturnValue();
    await prepare(["a.mov"]);
    const frame = await waitFor(() => {
      const img = screen.getByRole("region", { name: "按天概览" }).querySelector("img");
      expect(img).not.toBeNull();
      return img as HTMLImageElement;
    });
    fireEvent.mouseEnter(frame.parentElement as HTMLElement);
    const player = await waitFor(
      () => {
        const found = frame.parentElement?.querySelector("video");
        expect(found).not.toBeNull();
        return found as HTMLVideoElement;
      },
      { timeout: 2000 },
    );
    const line = player.nextElementSibling as HTMLElement;
    const play = (videoWidth: number) => {
      Object.defineProperties(player, {
        videoWidth: { value: videoWidth, configurable: true },
        duration: { value: 10, configurable: true },
        currentTime: { value: 5, configurable: true, writable: true },
      });
      fireEvent.timeUpdate(player);
    };
    play(0);
    expect(line.style.width).toBe("0%");
    play(1920);
    await waitFor(() => expect(line.style.width).toBe("50%"));
  });

  it("shows every file's saved small image when a pending work is opened in a tab without its files", async () => {
    const draft = openDraft(["a.mov", "b.mov", "2-c.mov"]);
    for (const file of draft.files) fake.putThumbnail(draft.id, file.id, new ArrayBuffer(4));
    await openWork(draft);
    expect(await screen.findByText("这个标签页没有这些文件，开始生成前要重新选择")).toBeInTheDocument();
    await waitFor(() =>
      expect(frames().map((img) => img.getAttribute("src"))).toEqual(
        draft.files.map(
          (file) =>
            `/api/v1/videocut/projects/${encodeURIComponent(draft.id)}/files/${encodeURIComponent(file.id)}/thumbnail`,
        ),
      ),
    );
  });

  it("draws a grey block, without the file's name, where there is no picture or it does not load", async () => {
    const draft = openDraft(["a.mov", "b.mov"]);
    fake.putThumbnail(draft.id, draft.files[0].id, new ArrayBuffer(4));
    await openWork(draft);
    const overview = screen.getByRole("region", { name: "按天概览" });
    const card = (name: string) => box(name).parentElement as HTMLElement;
    expect(card("b.mov").querySelector("img")).toBeNull();
    expect(card("b.mov")).toHaveAttribute("title", "b.mov");
    const img = await waitFor(() => {
      const found = card("a.mov").querySelector("img");
      expect(found).not.toBeNull();
      return found;
    });
    vi.useFakeTimers({ shouldAdvanceTime: true });
    // The image is asked for three times (RetryImage), then the block stays.
    for (const wait of [1_000, 3_000]) {
      fireEvent.error(card("a.mov").querySelector("img") as HTMLImageElement);
      expect(card("a.mov").querySelector("img")).toBeNull();
      await act(async () => vi.advanceTimersByTime(wait));
    }
    expect(card("a.mov").querySelector("img")).not.toBe(img);
    fireEvent.error(card("a.mov").querySelector("img") as HTMLImageElement);
    expect(card("a.mov").querySelector("img")).toBeNull();
    expect(within(overview).queryByText("a.mov")).toBeNull();
    expect(within(overview).queryByText("b.mov")).toBeNull();
  });

  it("saves the small images an older work lacks once its files are chosen again (重新选择文件继续)", async () => {
    const draft = openDraft(["a.mov", "b.mov"]);
    await openWork(draft);
    expect(frames()).toEqual([]);
    picked.files = [video("a.mov"), video("b.mov")];
    await userEvent.click(await screen.findByRole("button", { name: "重新选择文件继续" }));
    // This tab's own frames show at once; the NAS keeps a copy of each.
    await waitFor(() =>
      expect(frames().map((img) => img.getAttribute("src")?.startsWith("blob:"))).toEqual([true, true]),
    );
    await waitFor(() => expect(fake.project(draft.id).files.map((file) => file.hasThumbnail)).toEqual([true, true]));
  });

  it("selects a whole day, and puts portrait files first on 竖拍", async () => {
    await prepare(["a.mov", "v-a.mov", "b2.mov"]);
    await waitFor(() => expect(box("b2.mov")).toBeChecked());
    const dayBox = screen.getByRole("checkbox", { name: /^勾选 11-02/ });
    await userEvent.click(dayBox);
    await waitFor(() => expect(box("a.mov")).not.toBeChecked());
    expect(box("v-a.mov")).not.toBeChecked();
    expect(box("b2.mov")).toBeChecked();
    expect(screen.getByText("已排除·2段")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "竖拍1" }));
    // #952 P2-1.
    expect(await screen.findByText("竖拍已排到每天前面，另一类压暗")).toBeInTheDocument();
    const day = dayBox.closest("div")?.parentElement as HTMLElement;
    const order = within(day)
      .getAllByRole("checkbox", { name: /^勾选 .*\.mov$/ })
      .map((input) => input.getAttribute("aria-label"));
    expect(order).toEqual(["勾选 v-a.mov", "勾选 a.mov"]);
    await userEvent.click(screen.getByRole("button", { name: "横拍2" }));
    expect(await screen.findByText("横拍已排到每天前面，另一类压暗")).toBeInTheDocument();
  });

  // #952 P2-1: once read, the files 添加素材 took are said with their days.
  it("says how many files 添加素材 added and to which days (PRD A.3)", async () => {
    reading.held.add("c2.mov");
    await prepare(["a.mov"]);
    picked.files = [video("b.mov"), video("c2.mov"), video("a.mov")];
    await userEvent.click(screen.getByRole("button", { name: "+ 添加素材" }));
    await waitFor(() => expect(box("b.mov")).toBeChecked());
    // Not said until every file it took is read.
    expect(screen.queryByText(/已添加/)).toBeNull();
    for (const go of reading.waiting.splice(0)) go();
    expect(await screen.findByText("已添加2段，归入 11-02、11-03")).toBeInTheDocument();
  });

  // #980 review: a file the server never hears read of, its 报到 failing,
  // holds up no toast: this tab read it.
  it("says the files 添加素材 added when the server could not be told one was read", async () => {
    reading.held.add("b.mov");
    await prepare(["a.mov"]);
    picked.files = [video("b.mov")];
    await userEvent.click(screen.getByRole("button", { name: "+ 添加素材" }));
    await screen.findByRole("checkbox", { name: "勾选 b.mov" });
    server.use(http.post("/api/v1/videocut/projects/{projectId}/files", () => HttpResponse.error()));
    for (const go of reading.waiting.splice(0)) go();
    expect(await screen.findByText("已添加1段，归入 11-02")).toBeInTheDocument();
  });

  // #952: 添加素材 again before the first files are read says both at once
  // (decided with product).
  it("says the files of two 添加素材 together when the second comes before the first are read", async () => {
    reading.held.add("b.mov");
    await prepare(["a.mov"]);
    picked.files = [video("b.mov")];
    await userEvent.click(screen.getByRole("button", { name: "+ 添加素材" }));
    await screen.findByRole("checkbox", { name: "勾选 b.mov" });
    picked.files = [video("c2.mov")];
    await userEvent.click(screen.getByRole("button", { name: "+ 添加素材" }));
    await waitFor(() => expect(box("c2.mov")).toBeChecked());
    expect(screen.queryByText(/已添加/)).toBeNull();
    for (const go of reading.waiting.splice(0)) go();
    expect(await screen.findByText("已添加2段，归入 11-02、11-03")).toBeInTheDocument();
    expect(screen.queryByText(/已添加1段/)).toBeNull();
  });

  it("marks files not found after a reload, and takes one out on 跳过", async () => {
    reading.held.add("new.mov");
    const project = await prepare(["a.mov"]);
    picked.files = [video("new.mov")];
    await userEvent.click(screen.getByRole("button", { name: "+ 添加素材" }));
    await waitFor(() => expect(fake.project(project.id).fileCount).toBe(2));
    // The reload: this tab's files are gone; a.mov is chosen again.
    localImport.clear();
    localImport.rechoose(fake.project(project.id), [video("a.mov")]);
    expect(await screen.findByText("1段没找到文件")).toBeInTheDocument();
    expect(start()).toBeDisabled();
    // A file chosen again that the project does not have is said, not taken.
    picked.files = [video("other.mov")];
    await userEvent.click(
      within(screen.getByText("1段没找到文件").parentElement as HTMLElement).getByRole("button", {
        name: "重新选择文件",
      }),
    );
    expect(await screen.findByText("1个文件不在这个作品里，没有加入")).toBeInTheDocument();
    await userEvent.click(
      within(screen.getByText("1段没找到文件").parentElement as HTMLElement).getByRole("button", { name: "跳过" }),
    );
    expect(await screen.findByText("已跳过1段，不进入成片")).toBeInTheDocument();
    await waitFor(() => expect(fake.project(project.id).fileCount).toBe(1));
    await waitFor(() => expect(start()).toBeEnabled());
  });

  it("adds files up to 200 (添加素材)", async () => {
    // The existing files are already imported, as when reopening a work.
    const files = Array.from({ length: 198 }, (_, i) => listed(`${i}.mov`));
    const { project } = fake.create("create:near-limit", files);
    // The page's own polling: the tests' 30 ms keeps 198 files busy on CI.
    const overview = await openWork(project, 5_000);
    picked.files = [video("x.mov"), video("y.mov"), video("z.mov")];
    await userEvent.click(screen.getByRole("button", { name: "+ 添加素材" }));
    expect(await screen.findByText("一个作品最多200段，1段没有加入")).toBeInTheDocument();
    const saved = fake.project(project.id);
    expect(saved.fileCount).toBe(200);
    expect(saved.files.slice(198).map(({ name }) => name)).toEqual(["x.mov", "y.mov"]);
    expect(await overview.findByRole("checkbox", { name: "勾选 y.mov" })).toBeChecked();
    expect(overview.queryByRole("checkbox", { name: "勾选 z.mov" })).toBeNull();
  });

  it("offers no 重试 while a file is read again, and says nothing failed once it reads", async () => {
    reading.broken.add("bad-1.mov");
    await prepare(["a.mov", "bad-1.mov"]);
    const line = (await screen.findByText("1段导入失败")).parentElement as HTMLElement;
    reading.broken.delete("bad-1.mov");
    reading.held.add("bad-1.mov");
    const [, onFrame] = screen.getAllByRole("button", { name: "重试" });
    await userEvent.click(onFrame);
    await waitFor(() => expect(screen.queryByRole("button", { name: "重试" })).toBeNull());
    expect(within(line).queryByRole("button", { name: "重新选择文件" })).toBeNull();
    for (const go of reading.waiting.splice(0)) go();
    await waitFor(() => expect(box("bad-1.mov")).toBeChecked());
    expect(screen.queryByText(/重试失败/)).toBeNull();
  });

  it("says how many failed files 跳过 left out (PRD A.3)", async () => {
    reading.broken.add("bad-1.mov");
    reading.broken.add("bad-2.mov");
    const project = await prepare(["a.mov", "bad-1.mov", "bad-2.mov"]);
    const line = (await screen.findByText("2段导入失败")).parentElement as HTMLElement;
    await userEvent.click(within(line).getByRole("button", { name: "跳过失败的段" }));
    expect(await screen.findByText("已跳过2段，不进入成片")).toBeInTheDocument();
    expect(fake.project(project.id).fileCount).toBe(1);
  });

  // #952: skipping every file deletes the project (空作品), and the start
  // page says nothing of skipping. The start page still lists the sample.
  it("says nothing of 跳过 when it took the project's last file", async () => {
    reading.broken.add("bad-1.mov");
    const project = await prepare(["bad-1.mov"]);
    const line = (await screen.findByText("1段导入失败")).parentElement as HTMLElement;
    await userEvent.click(within(line).getByRole("button", { name: "跳过失败的段" }));
    const works = await screen.findByRole("region", { name: "作品" });
    expect(within(works).getByRole("button", { name: "示例" })).toBeInTheDocument();
    await waitFor(() => expect(within(works).queryByRole("button", { name: project.name })).toBeNull());
    expect(screen.queryByText(/已跳过/)).toBeNull();
  });

  it("says why 跳过 left the failed files, once", async () => {
    reading.broken.add("bad-1.mov");
    reading.broken.add("bad-2.mov");
    const project = await prepare(["a.mov", "bad-1.mov", "bad-2.mov"]);
    const line = (await screen.findByText("2段导入失败")).parentElement as HTMLElement;
    server.use(
      http.delete("/api/v1/videocut/projects/{projectId}/files/{fileId}", ({ response }) =>
        response(409).json({ error: { code: "project_state", message: "x" } }),
      ),
    );
    await userEvent.click(within(line).getByRole("button", { name: "跳过失败的段" }));
    expect(await screen.findByText("作品的状态已经变化，页面已刷新")).toBeInTheDocument();
    expect(screen.getAllByText("作品的状态已经变化，页面已刷新")).toHaveLength(1);
    expect(fake.project(project.id).fileCount).toBe(3);
  });

  it("shows a click on 勾选 at once and keeps it while saved, one change after another (连点)", async () => {
    const project = await prepare(["a.mov", "b.mov"]);
    await waitFor(() => expect(box("a.mov")).toBeChecked());
    // The server answers only when let go; the project is read every 30 ms meanwhile.
    const held: (() => void)[] = [];
    let reads = 0;
    server.use(
      http.patch("/api/v1/videocut/projects/{projectId}/selection", async () => {
        await new Promise<void>((go) => held.push(go));
        return undefined;
      }),
      http.get("/api/v1/videocut/projects/{projectId}", () => {
        reads += 1;
        return undefined;
      }),
    );
    await userEvent.click(box("a.mov"));
    expect(box("a.mov")).not.toBeChecked();
    await userEvent.click(box("a.mov"));
    expect(box("a.mov")).toBeChecked();
    await waitFor(() => expect(held).toHaveLength(1));
    // Reads of the project before the server took a change do not put back what was there.
    const before = reads;
    await waitFor(() => expect(reads).toBeGreaterThan(before + 2));
    expect(box("a.mov")).toBeChecked();
    // The second change waits for the first, so the server takes them in order.
    expect(held).toHaveLength(1);
    held.shift()?.();
    await waitFor(() => expect(held).toHaveLength(1));
    expect(fake.project(project.id).files[0].selected).toBe(false);
    expect(box("a.mov")).toBeChecked();
    held.shift()?.();
    await waitFor(() => expect(fake.project(project.id).files[0].selected).toBe(true));
    expect(box("a.mov")).toBeChecked();
  });

  it("puts back a 勾选 the server refused, without waiting for the next read", async () => {
    await prepare(["a.mov", "b.mov"], 60_000);
    await waitFor(() => expect(box("a.mov")).toBeChecked());
    server.use(
      http.patch("/api/v1/videocut/projects/{projectId}/selection", ({ response }) =>
        response(409).json({ error: { code: "project_state", message: "x" } }),
      ),
    );
    await userEvent.click(box("a.mov"));
    expect(await screen.findByText("作品的状态已经变化，页面已刷新")).toBeInTheDocument();
    await waitFor(() => expect(box("a.mov")).toBeChecked());
  });

  it("keeps 开始生成 off while this tab has only files not to upload, and offers them again", async () => {
    await prepare(["a.mov", "b.mov"]);
    await waitFor(() => expect(start()).toBeEnabled());
    await userEvent.click(box("b.mov"));
    await waitFor(() => expect(box("b.mov")).not.toBeChecked());
    // The reload, and only b.mov, which is not selected, chosen again.
    localImport.clear();
    picked.files = [video("b.mov")];
    await userEvent.click(await screen.findByRole("button", { name: "重新选择文件继续" }));
    await waitFor(() => expect(localImport.getSnapshot().entries).toHaveLength(1));
    expect(start()).toBeDisabled();
    expect(screen.getByText("这个标签页没有这些文件，开始生成前要重新选择")).toBeInTheDocument();
    // Choosing again a file this tab has already is not said to be another project's.
    picked.files = [video("a.mov"), video("b.mov")];
    await userEvent.click(screen.getByRole("button", { name: "重新选择文件继续" }));
    await waitFor(() => expect(start()).toBeEnabled());
    expect(screen.queryByText(/不在这个作品里/)).toBeNull();
  });

  it("offers both 重试 and 重新选择文件 when only some failed files are here", async () => {
    reading.broken.add("bad-1.mov");
    reading.broken.add("bad-2.mov");
    await prepare(["a.mov", "bad-1.mov", "bad-2.mov"]);
    await screen.findByText("2段导入失败");
    localImport.clear();
    picked.files = [video("a.mov"), video("bad-1.mov")];
    await userEvent.click(await screen.findByRole("button", { name: "重新选择文件继续" }));
    const line = (await screen.findByText("2段导入失败")).parentElement as HTMLElement;
    await waitFor(() => expect(within(line).getByRole("button", { name: "重试" })).toBeInTheDocument());
    expect(within(line).getByRole("button", { name: "重新选择文件" })).toBeInTheDocument();
  });

  it("keeps 开始生成 off while this tab has none of the files, until they are chosen again", async () => {
    await prepare(["a.mov"]);
    await waitFor(() => expect(start()).toBeEnabled());
    // The reload: this tab's files are gone.
    localImport.clear();
    expect(await screen.findByText("这个标签页没有这些文件，开始生成前要重新选择")).toBeInTheDocument();
    expect(start()).toBeDisabled();
    picked.files = [video("a.mov")];
    await userEvent.click(screen.getByRole("button", { name: "重新选择文件继续" }));
    await waitFor(() => expect(start()).toBeEnabled());
  });

  it("goes on after an upload was interrupted with the files this tab has (继续上传)", async () => {
    const project = await prepare(["a.mov", "b.mov"]);
    fake.generate(project.id, "g");
    fake.interrupt(project.id);
    await userEvent.click(await screen.findByRole("button", { name: "继续上传" }));
    await waitFor(() => expect(fake.project(project.id).state).toBe("uploading"));
  });

  it("stays on the film page, unsaid, when an upload this tab goes on with is interrupted", async () => {
    const project = await prepare(["a.mov", "b.mov"]);
    await userEvent.click(start());
    await waitFor(() => expect(venusUpload.getSnapshot()[project.id]).toBeDefined());
    expect(await screen.findByText("生成中")).toBeInTheDocument();
    fake.interrupt(project.id);
    // It resumes by itself once it can: no page change, no banner.
    await act(() => new Promise((resolve) => setTimeout(resolve, 200)));
    expect(screen.getByText("生成中")).toBeInTheDocument();
    expect(screen.queryByText(/上传中断|重新选择文件继续/)).toBeNull();
    expect(screen.queryByRole("region", { name: "按天概览" })).toBeNull();
    venusUpload.stop(project.id);
  });

  it("goes on after a reload once the files are chosen again, asked on the progress line and not in a banner (PRD A.2)", async () => {
    const project = await prepare(["a.mov", "b.mov"]);
    fake.generate(project.id, "g");
    fake.interrupt(project.id);
    // The reload: this tab's files are gone, and its upload with them.
    localImport.clear();
    venusUpload.stop(project.id);
    // In the place of the import's progress, which is done.
    const line = (await screen.findByText("文件在本机，重新选择文件继续")).parentElement as HTMLElement;
    expect(within(line).queryByText(/导入完成/)).toBeNull();
    expect(document.querySelector("[class*=banners]")).toBeNull();
    expect(screen.queryByRole("button", { name: "继续上传" })).toBeNull();
    picked.files = [video("a.mov"), video("b.mov")];
    await userEvent.click(within(line).getByRole("button", { name: "选择文件" }));
    await waitFor(() => expect(fake.project(project.id).state).toBe("uploading"));
  });

  it("continues with uploaded, reselected and new files, marking only the missing original", async () => {
    const project = await prepare(["a.mov", "b.mov", "c.mov", "unselected.mov"]);
    await userEvent.click(star("b.mov"));
    await waitFor(() => expect(star("b.mov")).toHaveAttribute("aria-pressed", "true"));
    await userEvent.click(star("c.mov"));
    await waitFor(() => expect(star("c.mov")).toHaveAttribute("aria-pressed", "true"));
    await userEvent.click(box("unselected.mov"));
    await waitFor(() => expect(box("unselected.mov")).not.toBeChecked());
    fake.generate(project.id, "g");
    fake.addVideo(project.id, "give:a", "asset:a", project.files[0].id);
    fake.interrupt(project.id);
    localImport.clear();

    reading.broken.add("broken.mov");
    picked.files = [video("b.mov"), video("extra.mov"), video("broken.mov")];
    await userEvent.click(await screen.findByRole("button", { name: "选择文件" }));
    expect(fake.project(project.id).files.find((file) => file.name === "c.mov")?.selected).toBe(true);
    await userEvent.click(await screen.findByRole("button", { name: "跳过并继续" }));
    expect(await screen.findByText("1 段没找到，已跳过")).toBeInTheDocument();
    expect(screen.getByText("1 段新素材无法读取，未加入")).toBeInTheDocument();
    const resumed = fake.project(project.id);
    expect(resumed.state).toBe("uploading");
    expect(resumed.progress).toMatchObject({ files: 3, uploaded: 1 });
    expect(resumed.files).toEqual([
      expect.objectContaining({ name: "a.mov", selected: true, upload: "done", assetId: "asset:a" }),
      expect.objectContaining({ name: "b.mov", selected: true, starred: true, upload: "none" }),
      expect.objectContaining({
        name: "c.mov",
        selected: false,
        starred: false,
        readFailed: false,
        missingOnResume: true,
      }),
      expect.objectContaining({ name: "unselected.mov", selected: false }),
      expect.objectContaining({ name: "extra.mov", selected: true, read: true, upload: "none" }),
    ]);

    venusUpload.stop(project.id);
    fake.interrupt(project.id);
    expect(await screen.findByText("未找到")).toBeInTheDocument();
    expect(box("c.mov")).toBeDisabled();
  });

  it("does not adopt the winning attempt when another tab wins the same manual resume", async () => {
    const project = await prepare(["a.mov", "b.mov"]);
    fake.generate(project.id, "g");
    fake.interrupt(project.id);
    localImport.clear();
    const heartbeat = vi.spyOn(fake, "heartbeat");

    server.use(
      http.post("/api/v1/videocut/projects/{projectId}/resume", async ({ params, request, response }) => {
        const body = await request.json();
        fake.resume(params.projectId, "winning-tab", undefined, body);
        return response(409).json({ error: { code: "project_state", message: "another tab won" } });
      }),
    );
    picked.files = [video("a.mov"), video("b.mov")];
    await userEvent.click(await screen.findByRole("button", { name: "选择文件" }));
    expect(await screen.findByText("作品的状态已经变化，页面已刷新")).toBeInTheDocument();
    expect(await screen.findByText("生成中")).toBeInTheDocument();
    expect(localImport.getSnapshot().entries.map((entry) => entry.file.name)).toContain("a.mov");

    await act(async () => {
      window.dispatchEvent(new Event("pagehide"));
    });
    expect(venusUpload.getSnapshot()[project.id]).toBeUndefined();
    expect(heartbeat.mock.calls.filter(([, attempt]) => attempt !== undefined)).toEqual([]);
    expect(fake.project(project.id).state).toBe("uploading");
  });

  it("recovers its own generate admission when the first response is lost", async () => {
    const project = await prepare(["a.mov"]);
    const keys: string[] = [];
    server.use(
      http.post("/api/v1/videocut/projects/{projectId}/generate", async ({ params, request, response }) => {
        const { requestKey } = await request.json();
        keys.push(requestKey);
        const started = fake.generate(params.projectId, requestKey);
        return keys.length === 1 ? HttpResponse.error() : response(200).json(started);
      }),
    );
    await userEvent.click(start());
    await waitFor(() => expect(venusUpload.getSnapshot()[project.id]).toBeDefined(), { timeout: 2000 });
    expect(keys).toEqual([keys[0], keys[0]]);
    expect(fake.project(project.id).uploadAttempt).toBe(1);
  });

  it("recovers a lost resume response with the same selection and retains the added file", async () => {
    const project = await prepare(["a.mov", "b.mov"]);
    const firstAttempt = fake.generate(project.id, "g").uploadAttempt ?? 0;
    fake.interrupt(project.id);
    localImport.clear();

    const received: { key: string; body: unknown }[] = [];
    let allowReply!: () => void;
    const reply = new Promise<void>((resolve) => {
      allowReply = resolve;
    });
    server.use(
      http.post("/api/v1/videocut/projects/{projectId}/resume", async ({ params, request, response }) => {
        const key = new URL(request.url).searchParams.get("requestKey") ?? "";
        const body = await request.json();
        received.push({ key, body });
        const accepted = fake.resume(params.projectId, key, undefined, body);
        if (received.length === 1) return HttpResponse.error();
        await reply;
        return response(200).json(accepted);
      }),
    );
    picked.files = [video("a.mov"), video("extra.mov")];
    await userEvent.click(await screen.findByRole("button", { name: "选择文件" }));
    await userEvent.click(await screen.findByRole("button", { name: "跳过并继续" }));
    await waitFor(() => expect(received).toHaveLength(2), { timeout: 2000 });
    expect(received[0].key).toBeTruthy();
    expect(received[1]).toEqual(received[0]);
    expect(localImport.getSnapshot().entries.map((entry) => entry.file.name)).toContain("extra.mov");
    expect(venusUpload.getSnapshot()[project.id]).toBeUndefined();

    allowReply();
    expect(await screen.findByText("1 段没找到，已跳过")).toBeInTheDocument();
    await waitFor(() => expect(venusUpload.left(project.id).map((file) => file.name)).toContain("extra.mov"));
    expect(fake.project(project.id)).toMatchObject({ fileCount: 3, uploadAttempt: firstAttempt + 1 });
  });

  it("lets the NAS count an original that arrived after choosing to resume", async () => {
    const project = await prepare(["a.mov", "b.mov"]);
    fake.generate(project.id, "g");
    fake.interrupt(project.id);
    localImport.clear();

    reading.held.add("extra.mov");
    picked.files = [video("extra.mov")];
    await userEvent.click(await screen.findByRole("button", { name: "选择文件" }));
    await userEvent.click(await screen.findByRole("button", { name: "跳过并继续" }));
    await waitFor(() => expect(reading.waiting).toHaveLength(1));
    fake.addVideo(project.id, "give:a", "asset:a", project.files[0].id);
    await act(async () => {
      for (const go of reading.waiting.splice(0)) go();
    });

    expect(await screen.findByText("1 段没找到，已跳过")).toBeInTheDocument();
    expect(screen.queryByText("没找到要上传的原素材，请重新选择文件")).toBeNull();
    const resumed = fake.project(project.id);
    expect(resumed.state).toBe("uploading");
    expect(resumed.files).toEqual([
      expect.objectContaining({ name: "a.mov", selected: true, upload: "done", assetId: "asset:a" }),
      expect.objectContaining({ name: "b.mov", selected: false, missingOnResume: true }),
      expect.objectContaining({ name: "extra.mov", selected: true, upload: "none" }),
    ]);
  });

  it("keeps the original list when neither a matching nor an uploaded original is available", async () => {
    const project = await prepare(["a.mov", "b.mov"]);
    fake.generate(project.id, "g");
    fake.interrupt(project.id);
    localImport.clear();

    const wrongSize = new File([new Uint8Array(11)], "a.mov", { lastModified: modified });
    const wrongTime = new File([new Uint8Array(10)], "b.mov", { lastModified: modified + 1 });
    picked.files = [wrongSize, wrongTime, video("completely-new.mov")];
    const choose = await screen.findByRole("button", { name: "选择文件" });
    await userEvent.click(choose);
    await userEvent.click(await screen.findByRole("button", { name: "跳过并继续" }));
    expect(await screen.findByText("没找到要上传的原素材，请重新选择文件")).toBeInTheDocument();
    expect(fake.project(project.id).state).toBe("upload_interrupted");
    expect(fake.project(project.id).files).toEqual([
      expect.objectContaining({ name: "a.mov", selected: true }),
      expect.objectContaining({ name: "b.mov", selected: true }),
    ]);
    expect(localImport.getSnapshot().entries).toHaveLength(0);

    picked.files = [video("b.mov")];
    await userEvent.click(choose);
    await userEvent.click(await screen.findByRole("button", { name: "跳过并继续" }));
    expect(await screen.findByText("1 段没找到，已跳过")).toBeInTheDocument();
    expect(fake.project(project.id).state).toBe("uploading");
    venusUpload.stop(project.id);
  });

  it("keeps the missing originals selected if the member cancels resume after reload", async () => {
    const project = await prepare(["a.mov", "b.mov", "c.mov"]);
    fake.generate(project.id, "g");
    fake.addVideo(project.id, "give:a", "asset:a", project.files[0].id);
    fake.interrupt(project.id);
    localImport.clear();

    const choose = await screen.findByRole("button", { name: "选择文件" });
    expect(screen.queryByRole("button", { name: "继续上传" })).toBeNull();
    picked.files = [video("b.mov")];
    await userEvent.click(choose);
    expect(await screen.findByRole("alertdialog", { name: "跳过缺失素材？" })).toHaveTextContent("有 1 段素材未找到");
    await userEvent.click(screen.getByRole("button", { name: "取消" }));

    expect(fake.project(project.id).state).toBe("upload_interrupted");
    expect(fake.project(project.id).files.every((file) => file.selected && !file.missingOnResume)).toBe(true);
  });

  it("asks again when another local file goes missing before the member confirms", async () => {
    const project = await prepare(["a.mov", "b.mov", "c.mov"]);
    fake.generate(project.id, "g");
    fake.interrupt(project.id);
    venusUpload.stop(project.id);
    localImport.clear();
    localImport.rechoose(fake.project(project.id), [video("a.mov")]);

    picked.files = [video("b.mov")];
    await userEvent.click(await screen.findByRole("button", { name: "选择文件" }));
    const dialog = await screen.findByRole("alertdialog", { name: "跳过缺失素材？" });
    expect(dialog).toHaveTextContent("有 1 段素材未找到");
    await act(async () => localImport.clear());
    await userEvent.click(within(dialog).getByRole("button", { name: "跳过并继续" }));

    expect(await screen.findByText("可续传的素材发生变化，请重新选择文件，再确认要跳过哪些素材")).toBeInTheDocument();
    expect(fake.project(project.id).state).toBe("upload_interrupted");
    expect(fake.project(project.id).files.every((file) => file.selected && !file.missingOnResume)).toBe(true);
  });

  it("goes on with the files this tab has, or asks for the rest, after an upload was interrupted", async () => {
    const project = await prepare(["a.mov", "b.mov"]);
    fake.generate(project.id, "g");
    fake.interrupt(project.id);
    venusUpload.stop(project.id);
    // This tab has a.mov only.
    localImport.clear();
    picked.files = [video("a.mov")];
    localImport.rechoose(fake.project(project.id), picked.files);
    const line = (await screen.findByText("文件在本机，重新选择文件继续")).parentElement as HTMLElement;
    expect(within(line).getByRole("button", { name: "继续上传" })).toBeInTheDocument();
    picked.files = [video("b.mov")];
    await userEvent.click(within(line).getByRole("button", { name: "选择文件" }));
    await waitFor(() => expect(fake.project(project.id).state).toBe("uploading"));
  });
});
