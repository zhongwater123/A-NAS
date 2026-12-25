import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { http, server } from "../../../test/server";
import type { Project } from "../../api/client";
import { VenusFake } from "../../mocks/fake";
import { videocutHandlers } from "../../mocks/handlers";
import { photoAlbum } from "../../model/album";
import { localImport } from "../../model/localImport";
import { venusUpload } from "../../model/venusUpload";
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
vi.mock("../../model/album", () => ({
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
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockReturnValue();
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
  return fake.create(
    `create:${names.join()}`,
    names.map((name) => listed(name)),
  ).project;
}

async function openWork(project: Project, poll = 30) {
  render(<VideoCutPanel poll={poll} />);
  await userEvent.click(await screen.findByRole("button", { name: project.name }));
  await waitFor(() =>
    expect(
      screen.queryByRole("region", { name: "按天概览" }) ?? screen.queryByRole("dialog", { name: "全部导入失败" }),
    ).toBeInTheDocument(),
  );
}

const frames = () => [...screen.getByRole("region", { name: "按天概览" }).querySelectorAll("img")];
const start = () => screen.getByRole("button", { name: /^(开始 AI 剪辑|素材导入中…|等待继续导入)$/ });
const box = (name: string) => screen.getByRole("checkbox", { name: `勾选 ${name}` });

function occupyUploadSlot() {
  const { project } = fake.create("create:other", [listed("other.mov", "2026-11-04T20:00:00+08:00")]);
  fake.generate(project.id, "generate:other");
  return project.id;
}

describe("the prepare page's files", () => {
  it("keeps stars through bulk selection, asks before adding omitted stars, and unstars an individual click", async () => {
    const work = await prepare(["a.mov", "b.mov", "v.mov"]);
    const star = () => screen.getByRole("button", { name: "星标 a.mov" });
    await userEvent.click(box("a.mov"));
    await userEvent.click(star());
    expect(box("a.mov")).not.toBeChecked();
    expect(await screen.findByText("已星标，生成时一定保留（1/5）")).toBeVisible();
    await userEvent.click(start());
    expect(await screen.findByRole("alertdialog")).toHaveTextContent("有 1 段星标素材尚未勾选");
    await userEvent.click(screen.getByRole("button", { name: "返回调整" }));
    expect(box("a.mov")).not.toBeChecked();
    await userEvent.click(screen.getByRole("button", { name: "全选" }));
    await userEvent.click(box("a.mov"));
    await waitFor(() => expect(fake.project(work.id).files[0]).toMatchObject({ selected: false, starred: false }));
    await userEvent.click(star());
    await userEvent.click(screen.getByRole("button", { name: "全选" }));
    await userEvent.click(screen.getByRole("button", { name: "取消全选" }));
    expect(start()).toBeDisabled();
    await userEvent.click(box("b.mov"));
    await userEvent.click(start());
    await userEvent.click(await screen.findByRole("button", { name: "勾选并继续" }));
    await waitFor(() => expect(fake.project(work.id).files[0]).toMatchObject({ selected: true, starred: true }));
    await waitFor(() => expect(fake.project(work.id).state).toBe("uploading"));
  });
  it("counts stars across filters and refuses the sixth without changing selection", async () => {
    const work = await prepare(["a.mov", "b.mov", "c.mov", "d.mov", "e.mov", "v.mov"]);
    await waitFor(() => expect(start()).toBeEnabled());
    for (const letter of "abcde")
      await userEvent.click(await screen.findByRole("button", { name: "星标 " + letter + ".mov" }));
    await userEvent.click(screen.getByRole("button", { name: "竖屏 1" }));
    await userEvent.click(screen.getByRole("button", { name: "星标 v.mov" }));
    expect(await screen.findByText("最多星标5段")).toBeVisible();
    await waitFor(() => expect(fake.project(work.id).files.filter((f) => f.starred)).toHaveLength(5));
    expect(box("v.mov")).toBeChecked();
  });

  it("labels sample clips by their stable identity and leaves local durations intact", async () => {
    const name = "venus-mountain-2.mp4";
    const example = new File(["sample"], name, { lastModified: Date.UTC(2026, 10, 14, 8, 1) });
    await localImport.addToPanel([video(name), example]);
    await waitFor(() =>
      expect(localImport.getSnapshot().entries.filter((entry) => entry.state === "read")).toHaveLength(2),
    );
    await openWork(await localImport.create(), 30);

    expect(screen.getByText("示例 02")).toBeInTheDocument();
    expect(screen.getByText("0:08")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "竖屏 2" }));
    expect(screen.getByText("示例 02")).toBeInTheDocument();
  });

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
    expect(start()).toHaveTextContent("素材导入中…");
    expect(box("b.mov")).toBeDisabled();
    expect(box("b.mov")).not.toBeChecked();
    expect(screen.getByText("已选 1 / 1")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "横屏 1" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "取消全选" }));
    await waitFor(() => expect(box("a.mov")).not.toBeChecked());
    expect(screen.getByText(/已就绪 1 \/ 2 段/)).toBeInTheDocument();
    for (const go of reading.waiting.splice(0)) go();
    expect(await screen.findByText("✓ 已导入 2 段")).toBeInTheDocument();
    await waitFor(() => expect(start()).toBeEnabled());
    expect(screen.getByText("已选 1 / 2")).toBeInTheDocument();
    expect(box("b.mov")).toBeChecked();
    expect(box("a.mov")).not.toBeChecked();
  });

  it("keeps an unreadable star until the user explicitly removes it", async () => {
    const work = openDraft(["keep.mov", "bad.mov"]);
    const file = work.files[1];
    fake.select(work.id, [{ fileId: file.id, starred: true }]);
    fake.addFiles(work.id, [
      { name: file.name, modifiedAt: file.modifiedAt, size: file.size, readFailed: true, read: true },
    ]);
    await openWork(work);
    await userEvent.click(await screen.findByRole("button", { name: /1 个文件未导入/ }));
    expect(screen.getByRole("button", { name: "忽略" })).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "取消星标「bad.mov」" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "忽略" })).toBeEnabled());
    expect(fake.project(work.id).files[1].starred).toBe(false);
  });

  it("deselects files it could not read, and selects one again once a retry reads it (读取失败后重试)", async () => {
    reading.broken.add("bad-1.mov");
    reading.broken.add("bad-2.mov");
    await prepare(["a.mov", "bad-1.mov", "bad-2.mov"]);
    await screen.findByRole("button", { name: /2 个文件未导入/ });
    expect(screen.queryByRole("checkbox", { name: "勾选 bad-1.mov" })).toBeNull();
    // The others go on: 开始生成 is open without them.
    expect(start()).toBeEnabled();
    reading.broken.delete("bad-1.mov");
    await userEvent.click(screen.getByRole("button", { name: /2 个文件未导入/ }));
    reading.held.add("bad-1.mov");
    await userEvent.click(await screen.findByRole("button", { name: "重新导入 2 个" }));
    expect(await screen.findByRole("button", { name: "正在重新导入…" })).toBeDisabled();
    await waitFor(() => expect(reading.waiting.length).toBeGreaterThan(0));
    reading.held.clear();
    await act(async () => {
      for (const release of reading.waiting.splice(0)) release();
    });
    await screen.findByRole("button", { name: /1 个文件未导入/ });
    await waitFor(() => expect(box("bad-1.mov")).toBeChecked());
    expect(screen.queryByRole("checkbox", { name: "勾选 bad-2.mov" })).toBeNull();
    expect(screen.queryByText(/无法读取/)).toBeNull();
  });

  it("says to select one file when every selected one failed (勾选的段全部读取失败)", async () => {
    reading.broken.add("bad-1.mov");
    await prepare(["bad-1.mov"]);
    await screen.findByText("全部导入失败");
    await userEvent.click(screen.getByRole("button", { name: "返回准备页" }));
    expect(await screen.findByText("至少勾选1段")).toBeInTheDocument();
    expect(start()).toBeDisabled();
  });

  it("allows clearing the last clip and blocks generation until one is selected", async () => {
    const project = await prepare(["a.mov"]);
    await userEvent.click(box("a.mov"));
    await waitFor(() => expect(fake.project(project.id).files[0].selected).toBe(false));
    expect(screen.getByText("已选 0 / 1")).toBeInTheDocument();
    expect(start()).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "全选" }));
    await waitFor(() => expect(start()).toBeEnabled());
  });

  it("previews only the brushed clips, rolls back on Escape and saves one change on release", async () => {
    const project = await prepare(["a.mov", "b.mov", "c.mov", "d.mov"]);
    await waitFor(() => expect(box("d.mov")).toBeChecked());
    const checkboxes = ["a.mov", "b.mov", "c.mov", "d.mov"].map(box);
    const area = checkboxes[0].closest("section")?.lastElementChild as HTMLElement;
    vi.spyOn(area, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 500, 400));
    for (const [i, input] of checkboxes.entries())
      vi.spyOn(input, "getBoundingClientRect").mockReturnValue(new DOMRect(i * 100, i === 1 ? 200 : 100, 90, 60));
    const pointer = { pointerId: 1, pointerType: "mouse", isPrimary: true, button: 0, buttons: 1, clientY: 130 };
    const drag = () => {
      fireEvent.pointerDown(checkboxes[0], { ...pointer, clientX: 20 });
      fireEvent.pointerMove(window, { ...pointer, clientX: 330 });
      fireEvent.pointerMove(window, { ...pointer, clientX: 30 });
    };
    drag();
    expect(screen.getByText("已选 1 / 4")).toBeInTheDocument();
    expect(checkboxes[1]).toBeChecked();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.getByText("已选 4 / 4")).toBeInTheDocument();
    expect(fake.project(project.id).files.every((file) => file.selected)).toBe(true);
    const save = vi.spyOn(fake, "select");
    drag();
    fireEvent.pointerUp(window, { ...pointer, clientX: 30, buttons: 0 });
    fireEvent.click(checkboxes[0], { detail: 1 });
    await waitFor(() =>
      expect(fake.project(project.id).files.map((file) => file.selected)).toEqual([false, true, false, false]),
    );
    expect(save).toHaveBeenCalledOnce();
  });

  it("ignores a quick pass and starts loading only the clip hovered for 100 ms", async () => {
    await prepare(["a.mov", "b.mov"]);
    const first = box("a.mov");
    const second = box("b.mov");
    const mouse = { pointerType: "mouse" };
    vi.useFakeTimers();
    fireEvent.pointerEnter(first, mouse);
    await act(() => vi.advanceTimersByTimeAsync(50));
    fireEvent.pointerLeave(first, mouse);
    fireEvent.pointerEnter(second, mouse);
    await act(() => vi.advanceTimersByTimeAsync(50));
    expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(50));
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalledOnce();
    fireEvent.pointerLeave(second, mouse);
    expect(document.querySelector("video")).toBeNull();
  });

  it("moves the preview's line only while there is a picture (Chrome 解不出 HEVC 时进度线不走)", async () => {
    await prepare(["a.mov"]);
    const frame = await waitFor(() => {
      const img = screen.getByRole("region", { name: "按天概览" }).querySelector("img");
      expect(img).not.toBeNull();
      return img as HTMLImageElement;
    });
    fireEvent.pointerEnter(box("a.mov"), { pointerType: "mouse" });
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
    fireEvent.loadedData(player);
    expect(player.style.visibility).toBe("hidden");
    play(0);
    expect(line.style.width).toBe("0%");
    Object.defineProperty(player, "videoWidth", { value: 1920, configurable: true });
    player.currentTime = 0;
    fireEvent.loadedData(player);
    expect(player.style.visibility).toBe("visible");
    expect(line.style.width).toBe("0%");
    play(1920);
    await waitFor(() => expect(line.style.width).toBe("50%"));
    expect(screen.getByText("预览中")).toBeInTheDocument();
    fireEvent.pointerLeave(box("a.mov"), { pointerType: "mouse" });
    expect(screen.queryByText("预览中")).toBeNull();
    expect(player).not.toBeInTheDocument();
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

  it("filters ready files by orientation and selects within that filter only", async () => {
    const project = await prepare(["a.mov", "v-a.mov", "b2.mov"]);
    expect(await screen.findByText("已选 3 / 3")).toBeInTheDocument();
    expect(screen.getByText("11月2日 周一")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "竖屏 1" }));
    expect(screen.queryByRole("checkbox", { name: "勾选 a.mov" })).toBeNull();
    expect(screen.queryByText("11月3日 周二")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "取消全选" }));
    await waitFor(() =>
      expect(fake.project(project.id).files.map((file) => file.selected)).toEqual([true, false, true]),
    );
    expect(screen.getByText("已选 2 / 3")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "全部 3" }));
    expect(box("a.mov")).toBeChecked();
    expect(box("v-a.mov")).not.toBeChecked();
    expect(box("b2.mov")).toBeChecked();
  });

  it("keeps square and unknown clips in 全部 only", async () => {
    const project = openDraft(["square.mov", "unknown.mov"]);
    project.files[0].width = project.files[0].height;
    delete project.files[1].width;
    delete project.files[1].takenAt;
    await openWork(project);
    expect(screen.getByText("拍摄时间未知")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "横屏 0" }));
    expect(screen.getByText("没有符合条件的素材，试试「全部」")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "全选" })).toBeDisabled();
    expect(screen.getByText("已选 2 / 2")).toBeInTheDocument();
  });

  async function append() {
    await userEvent.click(screen.getByRole("button", { name: "添加素材" }));
    await userEvent.click(await screen.findByRole("button", { name: "选择视频" }));
  }
  it("counts only the appended batch, preserves selection and blocks concurrent adds", async () => {
    reading.held.add("c2.mov");
    await prepare(["a.mov"]);
    await userEvent.click(box("a.mov"));
    picked.files = [video("b.mov"), video("c2.mov"), video("a.mov")];
    await append();
    await waitFor(() => expect(box("b.mov")).toBeChecked());
    expect(screen.getByText(/已就绪 1 \/ 2 段/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "添加素材" })).toBeDisabled();
    for (const go of reading.waiting.splice(0)) go();
    await waitFor(() => expect(box("c2.mov")).toBeChecked());
    expect(box("a.mov")).not.toBeChecked();
  });
  it("marks files not found after a reload, and takes one out on 跳过", async () => {
    reading.held.add("new.mov");
    const project = await prepare(["a.mov"]);
    picked.files = [video("new.mov")];
    await append();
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
    // Polls as slowly as the page does by default (VideoCutPanel): the
    // tests' 30 ms keeps 198 files busy on CI.
    await openWork(project, 5_000);
    picked.files = [video("x.mov"), video("y.mov"), video("z.mov")];
    await append();
    expect(await screen.findByText(/还可以添加 2 段/)).toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("checkbox", { name: "勾选 x.mov" })).toBeNull();
    picked.files = [video("x.mov"), video("y.mov")];
    await append();
    await waitFor(() => expect(box("y.mov")).toBeChecked());
    await userEvent.click(await screen.findByRole("button", { name: "添加素材" }));
    await screen.findByText("已达 200 段上限");
  });
  it("can replace a full failed batch without losing the draft or its settings", async () => {
    const { project } = fake.create(
      "full-failure",
      Array.from({ length: 200 }, (_, i) => ({
        name: "bad-" + i + ".mov",
        size: 10,
        modifiedAt: new Date(modified).toISOString(),
        read: true,
        readFailed: true,
      })),
    );
    fake.settings(project.id, { aspect: "9:16", builtinSong: "builtin:road", style: "people" });
    await openWork(project, 60_000);
    const failed = await screen.findByRole("dialog", { name: "全部导入失败" });
    const back = within(failed).getByRole("button", { name: "返回准备页" });
    await waitFor(() => expect(back).toHaveFocus());
    await userEvent.keyboard("{Tab}{Escape}");
    expect(back).toHaveFocus();
    expect(screen.queryByRole("button", { name: "添加素材" })).toBeNull();
    const remove = vi.spyOn(fake, "removeFile");
    await userEvent.click(back);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(remove).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledWith(project.id, expect.any(String), true);
    expect(screen.getByText("暂无可用素材，请添加视频后继续")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /个文件未导入/ })).toBeNull();
    expect(start()).toBeDisabled();
    picked.files = [video("bad-1.mov")];
    await append();
    await waitFor(() => expect(start()).toBeEnabled());
    expect(fake.project(project.id).fileCount).toBe(1);
    expect(fake.project(project.id).settings).toMatchObject({
      aspect: "9:16",
      song: { id: "builtin:road" },
      style: "people",
    });
  });
  it("keeps failed details until ignored and removes only failed files", async () => {
    reading.broken.add("bad-1.mov");
    reading.broken.add("bad-2.mov");
    const project = await prepare(["a.mov", "bad-1.mov", "bad-2.mov"]);
    await userEvent.click(await screen.findByRole("button", { name: /2 个文件未导入/ }));
    await userEvent.click(screen.getByRole("button", { name: "忽略" }));
    await waitFor(() => expect(fake.project(project.id).fileCount).toBe(1));
    await waitFor(() => expect(localImport.getSnapshot().entries.map((e) => e.file.name)).toEqual(["a.mov"]));
  });
  it("says which file the full work no longer took, until ignored (#878)", async () => {
    reading.held.add("b.mov");
    const work = await prepare(["a.mov", "b.mov"]);
    // The computer slept: the server let the unread file go, and another
    // tab filled its place.
    fake.removeFile(work.id, work.files[1].id);
    fake.addFiles(
      work.id,
      Array.from({ length: 199 }, (_, i) => listed(`other-${i}.mov`)),
    );
    reading.held.clear();
    for (const go of reading.waiting.splice(0)) go();
    await userEvent.click(await screen.findByRole("button", { name: /^1 .*查看/ }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("b.mov")).toBeInTheDocument();
    expect(within(dialog).getByText("作品已满 200 段")).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole("button", { name: /忽略/ }));
    expect(screen.queryByRole("button", { name: /^1 .*查看/ })).not.toBeInTheDocument();
    expect(localImport.getSnapshot().refused.size).toBe(0);
  });

  it("retries the whole failed batch in place", async () => {
    reading.broken.add("bad-1.mov");
    const project = await prepare(["bad-1.mov"]);
    await screen.findByText("全部导入失败");
    reading.broken.clear();
    await userEvent.click(screen.getByRole("button", { name: "重新导入" }));
    await waitFor(() => expect(box("bad-1.mov")).toBeChecked());
    expect(fake.project(project.id).fileCount).toBe(1);
  });
  it("can report a locally recovered file again after a lost connection", async () => {
    reading.broken.add("bad-1.mov");
    const project = await prepare(["bad-1.mov"], 60_000);
    reading.broken.clear();
    server.use(http.post("/api/v1/videocut/projects/{projectId}/files", () => HttpResponse.error(), { once: true }));
    await userEvent.click(await screen.findByRole("button", { name: "重新导入" }));
    await screen.findByText("连接中断，请检查设备和网络后重新导入");
    expect(fake.project(project.id).files[0].readFailed).toBe(true);
    await userEvent.click(await screen.findByRole("button", { name: "重新导入" }));
    await waitFor(() => expect(box("bad-1.mov")).toBeChecked());
    expect(fake.project(project.id).fileCount).toBe(1);
  });
  it("says why 跳过 left the failed files, once", async () => {
    reading.broken.add("bad-1.mov");
    reading.broken.add("bad-2.mov");
    const project = await prepare(["a.mov", "bad-1.mov", "bad-2.mov"]);
    await userEvent.click(await screen.findByRole("button", { name: /2 个文件未导入/ }));
    const line = await screen.findByRole("dialog");
    server.use(
      http.delete("/api/v1/videocut/projects/{projectId}/files/{fileId}", ({ response }) =>
        response(409).json({ error: { code: "project_state", message: "x" } }),
      ),
    );
    await userEvent.click(within(line).getByRole("button", { name: "忽略" }));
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

  it("takes 开始生成 while a 勾选 is still saved, and generates with it once saved", async () => {
    const project = await prepare(["a.mov", "b.mov"]);
    await waitFor(() => expect(start()).toBeEnabled());
    let release = () => {};
    const saving = new Promise<void>((go) => {
      release = go;
    });
    server.use(
      http.patch("/api/v1/videocut/projects/{projectId}/selection", async () => {
        await saving;
        return undefined;
      }),
    );
    const generated = vi.spyOn(fake, "generate");
    await userEvent.click(box("a.mov"));
    expect(start()).toBeEnabled();
    await userEvent.click(start());
    await waitFor(() => expect(start()).toBeDisabled());
    expect(generated).not.toHaveBeenCalled();
    release();
    await waitFor(() => expect(generated).toHaveBeenCalledOnce());
    expect(fake.project(project.id).files.map((file) => file.selected)).toEqual([false, true]);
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
    await screen.findByRole("button", { name: /2 个文件未导入/ });
    localImport.clear();
    picked.files = [video("a.mov"), video("bad-1.mov")];
    await userEvent.click(await screen.findByRole("button", { name: "重新选择文件继续" }));
    await userEvent.click(await screen.findByRole("button", { name: /2 个文件未导入/ }));
    const line = await screen.findByRole("dialog");
    await waitFor(() => expect(within(line).getByRole("button", { name: /重新导入 1 个/ })).toBeInTheDocument());
    expect(within(line).getByRole("button", { name: "重新选择文件" })).toBeInTheDocument();
  });

  it.each([false, true])(
    "restores a failed original from the details picker after reload (add a namesake: %s)",
    async (extra) => {
      reading.broken.add("bad.mov");
      const project = await prepare(["a.mov", "bad.mov"]);
      await screen.findByRole("button", { name: /1 个文件未导入/ });
      const original = fake.project(project.id).files.find((f) => f.name === "bad.mov")?.id;
      localImport.clear();
      reading.broken.clear();
      picked.files = [video("a.mov")];
      await userEvent.click(await screen.findByRole("button", { name: "重新选择文件继续" }));
      await waitFor(() => expect(start()).toBeEnabled());
      await userEvent.click(await screen.findByRole("button", { name: /1 个文件未导入/ }));
      await userEvent.click(await screen.findByRole("button", { name: "重新选择文件" }));
      picked.files = [video("bad.mov"), video("bad.mov")];
      if (extra) picked.files.push(new File([new Uint8Array(10)], "bad.mov", { lastModified: modified + 1000 }));
      await userEvent.click(await screen.findByRole("button", { name: "选择视频" }));
      await waitFor(() =>
        expect(fake.project(project.id).files.find((f) => f.id === original)).toMatchObject({
          readFailed: false,
          selected: true,
        }),
      );
      await waitFor(() => expect(screen.queryByRole("button", { name: /个文件未导入/ })).toBeNull());
      expect(fake.project(project.id).fileCount).toBe(extra ? 3 : 2);
      expect(screen.getAllByRole("checkbox", { name: "勾选 bad.mov" })).toHaveLength(extra ? 2 : 1);
    },
  );
  it("keeps reselecting available until every selected original is here, including hidden clips", async () => {
    const project = openDraft(["a.mov", "v.mov", "sent.mov"]);
    Object.assign(project.files[1], { width: 1080, height: 1920 });
    Object.assign(project.files[2], { upload: "done", assetId: "asset:sent" });
    await openWork(project);
    picked.files = [video("a.mov")];
    await userEvent.click(await screen.findByRole("button", { name: "重新选择文件继续" }));
    await userEvent.click(screen.getByRole("button", { name: "横屏 2" }));
    expect(start()).toBeDisabled();
    expect(screen.getByText("还有 1 段已选素材需要重新选择")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "竖屏 1" }));
    await userEvent.click(screen.getByRole("button", { name: "取消全选" }));
    await waitFor(() => expect(start()).toBeEnabled());
    expect(screen.queryByRole("button", { name: "重新选择文件继续" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "全选" }));
    await waitFor(() => expect(start()).toBeDisabled());
    picked.files = [video("v.mov")];
    await userEvent.click(await screen.findByRole("button", { name: "重新选择文件继续" }));
    await waitFor(() => expect(start()).toBeEnabled());
    expect(screen.getByText("已选 3 / 3")).toBeInTheDocument();
  });
  it("does not generate when a star just included has no original in this tab", async () => {
    const project = openDraft(["a.mov", "star.mov"]);
    fake.select(project.id, [{ fileId: project.files[1].id, selected: false, starred: true }]);
    await openWork(project);
    picked.files = [video("a.mov")];
    await userEvent.click(await screen.findByRole("button", { name: "重新选择文件继续" }));
    await waitFor(() => expect(start()).toBeEnabled());
    const generated = vi.spyOn(fake, "generate");
    await userEvent.click(start());
    await userEvent.click(await screen.findByRole("button", { name: "勾选并继续" }));
    expect(await screen.findByText("请先补回星标原片，或取消该素材的星标")).toBeInTheDocument();
    expect(box("star.mov")).toBeChecked();
    expect(start()).toBeDisabled();
    expect(generated).not.toHaveBeenCalled();
  });
  it("asks for no file again after a reload when every clip is on the NAS", async () => {
    const { project } = fake.create("nas-only", [{ ...listed("cloud.mov"), nasAssetId: "ref:cloud" }]);
    await openWork(project);
    await waitFor(() => expect(start()).toBeEnabled());
    expect(screen.queryByRole("button", { name: /重新选择/ })).toBeNull();
    expect(screen.queryByText("这个标签页没有这些文件，开始生成前要重新选择")).toBeNull();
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
    expect(await screen.findByText("AI 生成")).toBeInTheDocument();
    fake.interrupt(project.id);
    // It resumes by itself once it can: no page change, no banner.
    await act(() => new Promise((resolve) => setTimeout(resolve, 200)));
    expect(screen.getByText("AI 生成")).toBeInTheDocument();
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
    expect(screen.getByRole("button", { name: "继续上传" })).toBeEnabled();
    picked.files = [video("a.mov"), video("b.mov")];
    await userEvent.click(within(line).getByRole("button", { name: "选择文件" }));
    await waitFor(() => expect(fake.project(project.id).state).toBe("uploading"));
  });

  it("checks a retained file after wake-up, keeps readable entries and lets the user edit the draft", async () => {
    const project = await prepare(["a.mov", "moved.mov"]);
    fake.generate(project.id, "g");
    fake.interrupt(project.id);
    const lost = localImport.getSnapshot().entries.find((entry) => entry.file.name === "moved.mov")!.file;
    // A moved original can still be in memory and expose its metadata.
    Object.defineProperty(lost, "arrayBuffer", { value: vi.fn() });
    Object.defineProperty(lost, "slice", {
      value: () => ({
        arrayBuffer: async () => {
          throw new DOMException("missing", "NotFoundError");
        },
      }),
    });
    server.use(
      http.post("/api/v1/videocut/projects/{projectId}/prepare", ({ params, response }) => {
        const changed = fake.project(params.projectId);
        changed.state = "pending";
        return response(200).json(changed);
      }),
    );
    await userEvent.click(await screen.findByRole("button", { name: "继续上传" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("无法读取「moved.mov」。还有 1 段素材可用。");
    await userEvent.click(within(dialog).getByRole("button", { name: "返回准备页" }));
    await waitFor(() => expect(fake.project(project.id).state).toBe("pending"));
    expect(localImport.getSnapshot().entries.map((entry) => entry.file.name)).toEqual(["a.mov"]);
    expect(fake.project(project.id).files.every((file) => file.selected)).toBe(true);
  });

  it("names an inaccessible starred original and refuses to skip it on resume", async () => {
    const project = await prepare(["a.mov", "b.mov"]);
    fake.select(project.id, [{ fileId: project.files[1].id, starred: true }]);
    fake.generate(project.id, "g");
    fake.interrupt(project.id);
    localImport.clear();
    picked.files = [video("a.mov")];
    await userEvent.click(await screen.findByRole("button", { name: "选择文件" }));
    const dialog = await screen.findByRole("alertdialog", { name: "跳过缺失素材？" });
    expect(dialog).toHaveTextContent("无法读取「b.mov」。还有 1 段素材可用。");
    expect(dialog).toHaveTextContent("该文件已加星标");
    expect(within(dialog).getByRole("button", { name: "跳过该文件" })).toBeDisabled();
    expect(within(dialog).getByRole("button", { name: "返回准备页" })).toBeEnabled();
    await userEvent.keyboard("{Escape}");
    expect(fake.project(project.id).state).toBe("upload_interrupted");
    expect(fake.project(project.id).files[1]).toMatchObject({ selected: true, starred: true });
  });

  it("continues with uploaded, reselected and new files, marking only the missing original", async () => {
    const project = await prepare(["a.mov", "b.mov", "c.mov", "unselected.mov"]);
    fake.select(
      project.id,
      project.files.slice(1, 2).map((file) => ({ fileId: file.id, starred: true })),
    );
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
    await userEvent.click(await screen.findByRole("button", { name: "跳过该文件" }));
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
    expect(await screen.findByText("AI 生成")).toBeInTheDocument();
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
    await userEvent.click(await screen.findByRole("button", { name: "跳过该文件" }));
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
    await userEvent.click(await screen.findByRole("button", { name: "跳过该文件" }));
    expect(screen.getByRole("alertdialog")).toHaveTextContent("b.mov");
    await userEvent.click(await screen.findByRole("button", { name: "跳过该文件" }));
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
    await userEvent.click(await screen.findByRole("button", { name: "跳过该文件" }));
    expect(screen.getByRole("alertdialog")).toHaveTextContent("b.mov");
    await userEvent.click(await screen.findByRole("button", { name: "跳过该文件" }));
    expect(await screen.findByText("没找到要上传的原素材，请重新选择文件")).toBeInTheDocument();
    expect(fake.project(project.id).state).toBe("upload_interrupted");
    expect(fake.project(project.id).files).toEqual([
      expect.objectContaining({ name: "a.mov", selected: true }),
      expect.objectContaining({ name: "b.mov", selected: true }),
    ]);
    expect(localImport.getSnapshot().entries).toHaveLength(0);

    picked.files = [video("b.mov")];
    await userEvent.click(choose);
    await userEvent.click(await screen.findByRole("button", { name: "跳过该文件" }));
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
    expect(screen.getByRole("button", { name: "继续上传" })).toBeEnabled();
    picked.files = [video("b.mov")];
    await userEvent.click(choose);
    expect(await screen.findByRole("alertdialog", { name: "跳过缺失素材？" })).toHaveTextContent(
      "无法读取「c.mov」。还有 2 段素材可用。",
    );
    await userEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "关闭" }));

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
    expect(dialog).toHaveTextContent("无法读取「c.mov」。还有 2 段素材可用。");
    await act(async () => localImport.clear());
    await userEvent.click(within(dialog).getByRole("button", { name: "跳过该文件" }));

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
