import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http as transport } from "msw";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { WindowFullscreenContext } from "../../../desktop/windowFullscreen";
import { entry, filesHandlers, folder, sharedSpace } from "../../../test/handlers/files";
import { http, server } from "../../../test/server";
import { inspectBatch } from "../../app/shell";
import { VenusFake } from "../../mocks/fake";
import { videocutHandlers } from "../../mocks/handlers";
import { localImport } from "../../model/localImport";
import { markDeparture } from "../../model/uploadDraft";
import { venusUpload } from "../../model/venusUpload";
import { VideoCutPanel } from "../../VideoCutPanel";
import { editedAt, stateLine } from "./WorkCards";

// The browser's reading stands in here: jsdom decodes no video. A held
// file waits until let go.
const reading = vi.hoisted(() => ({ held: new Set<string>(), waiting: [] as (() => void)[] }));
vi.mock("../../lib/localRead", async (actual) => ({
  ...(await actual<typeof import("../../lib/localRead")>()),
  readMetadata: async (file: File) => {
    if (reading.held.has(file.name)) await new Promise<void>((go) => reading.waiting.push(go));
    const takenAt = file.name === "earlier.mov" ? "2026-11-02T17:00:00+08:00" : "2026-11-02T20:00:00+08:00";
    return { duration: 8, width: 1920, height: 1080, takenAt };
  },
  readFirstFrame: async () => new Blob(["jpeg"], { type: "image/jpeg" }),
}));

const modified = Date.parse("2026-11-20T08:00:00Z");
const video = (name: string) => new File([new Uint8Array(10)], name, { lastModified: modified });

function dropSlowFolder(filename: string) {
  let finishScan: FileSystemEntriesCallback = () => {};
  const readEntries = vi
    .fn((done: FileSystemEntriesCallback) => done([]))
    .mockImplementationOnce((done) => {
      finishScan = done;
    });
  const folder = { isDirectory: true, name: "folder", createReader: () => ({ readEntries }) };
  drop([], [{ kind: "file", webkitGetAsEntry: () => folder as unknown as FileSystemDirectoryEntry }]);
  expect(readEntries).toHaveBeenCalledOnce();
  return async () => {
    const file = video(filename);
    const entry = { isFile: true, name: file.name, file: (done: FileCallback) => done(file) };
    await act(async () => finishScan([entry as unknown as FileSystemFileEntry]));
  };
}

let fake: VenusFake;
let startUpload: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  fake = new VenusFake({ advanceOnRead: false });
  server.use(...videocutHandlers(fake, http));
  // The web branch also runs in isolation, before the cancel-import contract.
  server.use(
    transport.post("*/api/v1/videocut/projects/:id/cancel-import", async ({ params, request }) => {
      const id = String(params.id);
      const { fileIds } = (await request.json()) as { fileIds: string[] };
      let project = fake.project(id);
      for (const file of project.files) {
        if (!fileIds.includes(file.id) || (file.read && !file.readFailed)) continue;
        const left = fake.removeFile(id, file.id);
        if (!left) return new HttpResponse(null, { status: 204 });
        project = left;
      }
      return HttpResponse.json(project);
    }),
  );
  // A project generated in another tab is uploaded from this one when it
  // has the files: venusUpload's, tested there.
  startUpload = vi.spyOn(venusUpload, "start").mockImplementation(() => undefined);
});

afterEach(() => {
  localImport.clear();
  reading.held.clear();
  startUpload.mockRestore();
});

function drop(files: File[], items: Pick<DataTransferItem, "kind" | "webkitGetAsEntry">[] = []) {
  fireEvent.drop(screen.getByRole("dialog"), { dataTransfer: { types: ["Files"], files, items } });
}
const button = (name: string | RegExp) => screen.findByRole("button", { name });
const click = async (name: string | RegExp) => userEvent.click(await button(name));
async function open() {
  render(<VideoCutPanel poll={40} />);
  await button("体验示例");
  await click("导入视频");
}
describe("v1.12 start", () => {
  it("creates and extends a NAS-only draft and generates it after reopening with no local files", async () => {
    const first = entry("山谷.mp4", { sizeBytes: 4 * 1024 ** 3 }),
      second = entry("山顶.mp4");
    const downloads = vi.fn();
    const created = vi.spyOn(fake, "create");
    const appended = vi.spyOn(fake, "addFiles");
    const generated = vi.spyOn(fake, "generate");
    const references: unknown[] = [];
    server.use(
      http.post("/api/v1/photos/nas-videos", async ({ request, response }) => {
        const body = await request.json();
        references.push(body);
        const { entryId } = body;
        return response(200).json({
          assetId: "ref:" + entryId,
          duration: 9,
          width: 1920,
          height: 1080,
          thumbnail: btoa("jpeg"),
        });
      }),
      http.get("/api/v1/files/{fileId}/content", () => {
        downloads();
        return HttpResponse.error();
      }),
      ...filesHandlers({ spaces: [sharedSpace], entries: [first, second] }),
    );
    await open();
    await click("NAS 存储");
    drop([video("dropped.mp4")]);
    await click("共享空间");
    await click(first.name);
    await click("导入所选视频");
    await click("添加素材");
    await click("NAS 存储");
    await click("共享空间");
    expect(await button(first.name)).toBeDisabled();
    await click(second.name);
    await click("导入所选视频");
    await screen.findByText("已选 2 / 2");
    const { id, name } = fake.list().items[0];
    await waitFor(() => expect(fake.project(id).files.map((f) => f.hasThumbnail)).toEqual([true, true]));
    expect(fake.project(id).files.map((f) => f.nasAssetId)).toEqual(["ref:" + first.id, "ref:" + second.id]);
    expect(localImport.getSnapshot().entries).toHaveLength(0);
    const selectedClip = screen.getByRole("checkbox", { name: "勾选 " + first.name });
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockReturnValue();
    fireEvent.pointerEnter(selectedClip, { pointerType: "mouse" });
    expect(document.querySelector("video")).toBeNull();
    await waitFor(() =>
      expect(document.querySelector("video")).toHaveAttribute(
        "src",
        "/api/v1/files/" + encodeURIComponent(first.id) + "/content?disposition=inline",
      ),
    );
    fireEvent.pointerLeave(selectedClip, { pointerType: "mouse" });
    expect(document.querySelector("video")).toBeNull();

    let pending: AbortSignal | undefined;
    server.use(
      http.get("/api/v1/spaces/{spaceId}/entries", async ({ request, response }) => {
        pending = request.signal;
        await new Promise<void>((resolve) => request.signal.addEventListener("abort", () => resolve(), { once: true }));
        return response(200).json({ items: [first, second] });
      }),
    );
    fireEvent.pointerEnter(selectedClip, { pointerType: "mouse" });
    await waitFor(() => expect(pending?.aborted).toBe(false));
    fireEvent.pointerLeave(selectedClip, { pointerType: "mouse" });
    await waitFor(() => expect(pending?.aborted).toBe(true));
    expect(document.querySelector("video")).toBeNull();

    await click("返回");
    await click(name);
    expect(await button("开始 AI 剪辑")).toBeEnabled();
    await click("开始 AI 剪辑");
    await waitFor(() => expect(fake.project(id).state).toBe("generating"));
    const identity = [first, second].map(({ id: entryId, name, sizeBytes: size, modifiedAt }) => ({
      entryId,
      name,
      size,
      modifiedAt,
    }));
    expect(references).toEqual(identity);
    const files = identity.map(({ entryId, ...file }) => ({
      ...file,
      read: true,
      nasAssetId: "ref:" + entryId,
      duration: 9,
      width: 1920,
      height: 1080,
    }));
    expect(created.mock.calls[0][1]).toEqual([files[0]]);
    expect(appended.mock.calls[0]).toEqual([id, [files[1]]]);
    expect(generated).toHaveBeenCalledWith(id, expect.any(String));
    expect(downloads).not.toHaveBeenCalled();
    expect(startUpload).not.toHaveBeenCalled();
  });
  it("names a work after the NAS folder that holds its videos", async () => {
    const clip = entry("a.mov", { parentId: "folder:云南" });
    server.use(
      http.post("/api/v1/photos/nas-videos", ({ response }) =>
        response(200).json({ assetId: "ref:a", duration: 9, width: 1920, height: 1080 }),
      ),
      ...filesHandlers({ spaces: [sharedSpace], entries: [folder("云南"), clip] }),
    );
    await open();
    await click("NAS 存储");
    await click("共享空间");
    await click("云南");
    await click(clip.name);
    await click("导入所选视频");
    await waitFor(() => expect(fake.list().items[0].name).toBe("云南"));
  });

  it("retries a lost NAS creation response without duplicating the work", async () => {
    const requests: unknown[] = [];
    server.use(
      http.post("/api/v1/photos/nas-videos", ({ response }) =>
        response(200).json({ assetId: "ref:1", duration: 5, width: 1280, height: 720 }),
      ),
      http.post("/api/v1/videocut/projects", async ({ request, response }) => {
        const body = await request.json();
        requests.push(body);
        const { project, created } = fake.create(body.requestKey, body.files, body.importDraftId);
        return created ? HttpResponse.error() : response(200).json(project);
      }),
      ...filesHandlers({ spaces: [sharedSpace], entries: [entry("trip.mp4")] }),
    );
    await open();
    await click("NAS 存储");
    await click("共享空间");
    await click("trip.mp4");
    await click("导入所选视频");
    await screen.findByText(/未能保存素材引用/);
    await click("重试读取");
    await screen.findByText("已选 1 / 1");
    expect(requests).toHaveLength(2);
    expect(requests[1]).toEqual(requests[0]);
    expect(fake.list().items.filter((work) => !work.sample)).toHaveLength(1);
  });

  it("only requests a local file in a mixed draft after a reload", async () => {
    const { project } = fake.create("mixed", [
      { name: "local.mov", modifiedAt: new Date(modified).toISOString(), size: 10, read: true, duration: 8 },
      {
        name: "cloud.mov",
        modifiedAt: new Date(modified).toISOString(),
        size: 10,
        read: true,
        duration: 8,
        nasAssetId: "ref:cloud",
      },
    ]);
    render(<VideoCutPanel poll={40} />);
    await click(project.name);
    expect(await button("开始 AI 剪辑")).toBeDisabled();
    act(() => {
      localImport.rechoose(project, [video("local.mov"), video("cloud.mov")]);
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "开始 AI 剪辑" })).toBeEnabled());
    expect(localImport.getSnapshot().entries.map((e) => e.file.name)).toEqual(["local.mov"]);
  });
  it("isolates a directory walk from closing or reopening the dialog", async () => {
    await open();
    const finish = dropSlowFolder("one.mp4");
    await userEvent.keyboard("{Escape}");
    expect(await button("导入视频")).toHaveFocus();
    await click("导入视频");
    await finish();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(localImport.getSnapshot().entries).toHaveLength(0);
  });
  it("does not start on background drops, rejects empty, bad and oversized batches, accepts 200", async () => {
    render(<VideoCutPanel poll={40} />);
    fireEvent.drop(await button("导入视频"), { dataTransfer: { types: ["Files"], files: [video("no.mp4")] } });
    expect(localImport.getSnapshot().entries).toHaveLength(0);
    await click("导入视频");
    drop([]);
    await screen.findByText("文件夹内没有可导入的视频");
    drop([video("bad.avi"), new File([], "empty.mp4")]);
    await screen.findByText("没有可导入的视频");
    expect(screen.getByText("文件为空")).toBeInTheDocument();
    await click("重新选择");
    const files = Array.from({ length: 201 }, (_, i) => video(i + ".mp4"));
    drop(files);
    await screen.findByText(/本次选择 201/);
    expect(localImport.getSnapshot().entries).toHaveLength(0);
    const picked = files.slice(0, -1).map((file) => ({ file, directories: ["trip", "sub"] }));
    expect(inspectBatch(picked)).toMatchObject({ folderName: "trip", over: false });
    expect(inspectBatch(picked, undefined, 2).folderName).toBeUndefined();
    expect(inspectBatch([...picked, { file: video("a.txt"), directories: ["trip"] }]).rejected).toHaveLength(0);
  });
  it("opens immediately, keeps rejected files visible, then allows deleting only with confirmation", async () => {
    await open();
    drop([video("one.mp4"), video("bad.mkv")]);
    await screen.findByRole("region", { name: "按天概览" });
    await click(/1 个文件未导入/);
    await screen.findByText("bad.mkv");
    await click("关闭");
    await click("返回");
    const list = await screen.findByRole("region", { name: "我的作品" });
    await within(list).findByText("草稿");
    expect(screen.queryByText("体验示例")).toBeNull();
    await click(/的更多操作/);
    await userEvent.click(await screen.findByRole("menuitem", { name: "删除" }));
    await userEvent.keyboard("{Escape}");
    expect(screen.getByText("草稿")).toBeInTheDocument();
    await click(/的更多操作/);
    await userEvent.click(await screen.findByRole("menuitem", { name: "删除" }));
    const confirm = await screen.findByRole("alertdialog", { name: "删除作品？" });
    expect(confirm).toHaveTextContent("原始素材会保留。此操作无法撤销。");
    await click("删除");
    await button("体验示例");
  });
  it("takes no more files while the work is being made, so none is left out of it (#878)", async () => {
    let answer = () => {};
    const held = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const create = fake.create.bind(fake);
    server.use(
      http.post("/api/v1/videocut/projects", async ({ request, response }) => {
        const { requestKey, files } = await request.json();
        await held;
        return response(201).json(create(requestKey, files).project);
      }),
    );
    await open();
    drop([video("a.mov")]);
    await waitFor(() => expect(localImport.getSnapshot().creating).toBe(true));
    expect(await button("选择视频")).toBeDisabled();
    drop([video("late.mov")]);
    answer();
    await button("开始 AI 剪辑");
    expect(localImport.getSnapshot().entries.map((entry) => entry.file.name)).toEqual(["a.mov"]);
    expect(fake.list().items[0].fileCount).toBe(1);
  });

  it("keeps a paused read pending until resume", async () => {
    reading.held.add("wait.mov");
    await open();
    drop([video("wait.mov")]);
    await click("暂停导入");
    await act(async () => {
      reading.waiting.shift()?.();
    });
    expect(await button("等待继续导入")).toBeDisabled();
    await click("继续导入");
    await waitFor(() => expect(screen.getByRole("button", { name: "开始 AI 剪辑" })).toBeEnabled());
  });
  it("cancels a batch without ready files and removes the empty draft", async () => {
    reading.held.add("wait.mov");
    await open();
    drop([video("wait.mov")]);
    await click("取消导入");
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "取消导入" }));
    await button("体验示例");
    await act(async () => {
      reading.waiting.shift()?.();
    });
    expect(localImport.getSnapshot().entries).toHaveLength(0);
  });
  it("cancelling from a stale tab keeps originals completed by another window", async () => {
    reading.held.add("wait.mov");
    render(<VideoCutPanel poll={60_000} />);
    await click("导入视频");
    drop([video("wait.mov")]);
    await click("取消导入");
    const project = fake.list().items[0];
    const ready = {
      name: "wait.mov",
      size: 10,
      modifiedAt: new Date(modified).toISOString(),
      read: true,
      duration: 8,
      width: 1920,
      height: 1080,
    };
    fake.addFiles(project.id, [ready]);
    const remove = vi.spyOn(fake, "remove");
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "取消导入" }));
    await screen.findByText("已选 1 / 1");
    expect(remove).not.toHaveBeenCalled();
    await act(async () => {
      reading.waiting.shift()?.();
    });
    expect(fake.project(project.id).files).toHaveLength(1);
    expect(localImport.getSnapshot().entries[0].state).toBe("read");
  });
  it("chooses nothing with the press that opens a card's menu, wherever it is let go", async () => {
    const { project } = fake.create("create-1", [
      { name: "a.mp4", size: 1, modifiedAt: new Date().toISOString(), read: true, duration: 8 },
    ]);
    render(<VideoCutPanel poll={40} />);
    const item = (name: string) => screen.findByRole("menuitem", { name });
    const user = userEvent.setup(); // One pointer, held from one call to the next.
    // Twice: a choice made in the menu does not carry over to its next opening.
    for (const name of ["删除", "重命名"]) {
      await user.pointer({ keys: "[MouseLeft>]", target: await button(/的更多操作/) });
      await user.pointer([{ target: await item("删除") }, { keys: "[/MouseLeft]", target: await item("删除") }]);
      expect(screen.queryByRole("alertdialog")).toBeNull();
      await user.click(await item(name));
      if (name === "删除") {
        await screen.findByRole("alertdialog", { name: "删除作品？" });
        await click("取消");
      }
    }
    const input = await screen.findByRole<HTMLInputElement>("textbox", { name: "重命名" });
    await waitFor(() => expect(input).toHaveFocus());
    expect(input.value.slice(input.selectionStart ?? 0, input.selectionEnd ?? 0)).toBe(project.name);
  });
  it("validates names in place and cancels on Esc without opening a work", async () => {
    const { project } = fake.create("create-1", [
      { name: "a.mp4", size: 1, modifiedAt: new Date().toISOString(), read: true, duration: 8 },
    ]);
    render(<VideoCutPanel poll={40} />);
    await click(/的更多操作/);
    await userEvent.click(await screen.findByRole("menuitem", { name: "重命名" }));
    const input = await screen.findByRole("textbox");
    await userEvent.clear(input);
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(screen.queryByText("请输入作品名称")).toBeNull();
    await userEvent.keyboard("{Enter}");
    expect(await screen.findByText("请输入作品名称")).toBeInTheDocument();
    expect(input).toHaveAttribute("aria-invalid", "true");
    await userEvent.keyboard("{Escape}");
    expect(await button(/的更多操作/)).toHaveFocus();
    await button(project.name);
    expect(stateLine(project)).toBe("草稿");
    expect(stateLine({ ...project, state: "generating" })).toBe("正在生成");
    expect(stateLine({ ...project, state: "failed" })).toBe("生成失败");
    expect(stateLine({ ...project, state: "exported" })).toBe("已生成");
  });
  it("replays a lost creation response without duplicating a work or mixing later selections", async () => {
    const requests: unknown[] = [];
    server.use(
      http.post("/api/v1/videocut/projects", async ({ request, response }) => {
        const body = await request.json();
        requests.push(body);
        const { project, created } = fake.create(body.requestKey, body.files, body.importDraftId);
        return created ? HttpResponse.error() : response(200).json(project);
      }),
    );
    await open();
    drop([video("one.mp4")]);
    await screen.findByText("没能建好作品，请重试");
    if (!screen.queryByRole("dialog")) await click("导入视频");
    drop([video("one.mp4")]);
    await screen.findByText("已选 1 / 1");
    expect(requests).toHaveLength(2);
    expect(requests[1]).toEqual(requests[0]);
  });
  it("creates one editable nine-clip example and reopens the same draft", async () => {
    const videos = vi
      .spyOn(await import("../../model/example"), "sampleFiles")
      .mockResolvedValue(Array.from({ length: 9 }, (_, i) => video("sample-" + i + ".mp4")));
    try {
      render(<VideoCutPanel poll={40} />);
      await click("体验示例");
      await screen.findByText("已选 9 / 9");
      await click("返回");
      await button("山野旅行");
      await click(/的更多操作/);
      await userEvent.click(await screen.findByRole("menuitem", { name: "重命名" }));
      const input = await screen.findByRole("textbox");
      await userEvent.clear(input);
      await userEvent.type(input, " 周末旅行 {Enter}");
      await button("周末旅行");

      const region = await screen.findByRole("region", { name: "我的作品" });
      const card = await within(region).findByText("草稿");
      await userEvent.click(within(card.closest("article") as HTMLElement).getAllByRole("button")[0]);
      await screen.findByText("已选 9 / 9");
      expect(videos).toHaveBeenCalledOnce();
    } finally {
      videos.mockRestore();
    }
  });
  it("restores the previous pause state on dismissal and keeps only ready clips on confirmed leave", async () => {
    reading.held.add("wait.mov");
    await open();
    drop([video("first.mp4"), video("wait.mov")]);
    await screen.findByText(/已就绪 1 \/ 2 段/);
    await click("暂停导入");
    await click("返回");
    expect(await button("留在此页")).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    await button("继续导入");
    await click("返回");
    await click("仍要离开");
    await screen.findByText("草稿");
    await act(async () => {
      reading.waiting.shift()?.();
    });
    expect(localImport.getSnapshot().entries.map((e) => e.file.name)).toEqual(["first.mp4"]);
  });
  it("uses local calendar boundaries before elapsed minutes", () => {
    const now = new Date(2026, 0, 1, 0, 10);
    expect(editedAt(new Date(2025, 11, 31, 23, 55).toISOString(), now)).toBe("昨天");
    expect(editedAt(new Date(2026, 0, 1, 0, 7).toISOString(), now)).toBe("3 分钟前");
    expect(editedAt(new Date(2025, 11, 29).toISOString(), now)).toBe("2025年12月29日");
  });
});

// The rest of the page: the list, the covers, and what it did before v1.12 and still does.
describe("the start page", () => {
  const ready = (name: string) => ({
    name,
    size: 10,
    modifiedAt: new Date(modified).toISOString(),
    read: true,
    duration: 8,
  });

  it("ends the window's full screen from the top bar, there only while it is full (交叉评审 #1076)", async () => {
    const toggle = vi.fn();
    const panel = (full: boolean) => (
      <WindowFullscreenContext.Provider value={{ full, toggle }}>
        <VideoCutPanel poll={40} />
      </WindowFullscreenContext.Provider>
    );
    const { rerender } = render(panel(false));
    await button("体验示例");
    expect(screen.queryByRole("button", { name: "退出全屏" })).toBeNull();
    rerender(panel(true));
    await userEvent.click(within(screen.getByRole("banner")).getByRole("button", { name: "退出全屏" }));
    expect(toggle).toHaveBeenCalledOnce();
  });

  describe("选择文件夹", () => {
    // A browser that picks folders; jsdom has no webkitdirectory, as iOS Safari.
    function picksFolders() {
      Object.defineProperty(HTMLInputElement.prototype, "webkitdirectory", { configurable: true, value: false });
      onTestFinished(() => {
        delete (HTMLInputElement.prototype as { webkitdirectory?: boolean }).webkitdirectory;
      });
    }

    it("opens the folders' picker, and 选择视频 the videos' (M2-1)", async () => {
      picksFolders();
      // Each picker opened: whether it was the folder's.
      const opened: boolean[] = [];
      const clicked = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(function (
        this: HTMLInputElement,
      ) {
        opened.push(this.hasAttribute("webkitdirectory"));
      });
      onTestFinished(() => {
        clicked.mockRestore();
        // The videos' picker waits in the page until a file is chosen (chooseFiles).
        for (const input of document.querySelectorAll("body > input[type=file]")) input.remove();
      });
      await open();
      await click("选择文件夹");
      await click("选择视频");
      expect(opened).toEqual([true, false]);
    });

    it("is not offered where the browser cannot pick a folder (iOS Safari, 交叉评审)", async () => {
      await open();
      await button("选择视频");
      expect(screen.queryByRole("button", { name: "选择文件夹" })).toBeNull();
      expect(screen.queryByLabelText("选择文件夹")).toBeNull();
    });

    it("is not offered on Android, whose Chrome has webkitdirectory and picks files only (交叉评审)", async () => {
      picksFolders();
      Object.defineProperty(navigator, "userAgent", {
        configurable: true,
        value: "Mozilla/5.0 (Linux; Android 15) Chrome/140",
      });
      onTestFinished(() => {
        delete (navigator as { userAgent?: string }).userAgent;
      });
      await open();
      await button("选择视频");
      expect(screen.queryByRole("button", { name: "选择文件夹" })).toBeNull();
    });
  });

  it("asks to delete some first when the member keeps 999 projects already, and says it once (作品已满)", async () => {
    server.use(
      http.post("/api/v1/videocut/projects", ({ response }) =>
        response(422).json({ error: { code: "too_many_projects", message: "x" } }),
      ),
    );
    await open();
    drop([video("a.mov")]);
    expect(await screen.findAllByText("作品已满999个，请先删除一些不要的作品")).toHaveLength(1);
    expect(screen.queryByText("没能建好作品，请重试")).toBeNull();
    expect(screen.getByRole("region", { name: "我的作品" })).toBeInTheDocument();
  });

  it("says once that the example was not made when its videos do not load, and offers it again", async () => {
    server.use(transport.get("*/assets/venus/:clip", () => HttpResponse.error()));
    render(<VideoCutPanel poll={40} />);
    await click("体验示例");
    expect(await screen.findAllByText("没能建好作品，请重试")).toHaveLength(1);
    await waitFor(() => expect(screen.getByRole("button", { name: "体验示例" })).toBeEnabled());
    expect(fake.list().items.filter((work) => !work.sample)).toHaveLength(0);
  });

  it("lists the member's works last edited first, without the sample or a draft its closed tab left", async () => {
    const older = fake.create("k1", [ready("a.mp4")]).project;
    const newer = fake.create("k2", [ready("b.mp4")]).project;
    const items = fake.list().items;
    const edited = (id: string, updatedAt: string) => ({ ...items.find((work) => work.id === id)!, updatedAt });
    const departed = { ...edited(older.id, "2026-11-22T08:00:00Z"), id: "departed", state: "uploading" as const };
    markDeparture(departed);
    // The tab that uploaded it is closed: its session goes with it.
    sessionStorage.clear();
    onTestFinished(() => localStorage.clear());
    server.use(
      http.get("/api/v1/videocut/projects", ({ response }) =>
        response(200).json({
          items: [
            edited(older.id, "2026-11-20T08:00:00Z"),
            departed,
            ...items.filter((work) => work.sample),
            edited(newer.id, "2026-11-21T08:00:00Z"),
          ],
        }),
      ),
    );
    render(<VideoCutPanel poll={40} />);
    await button(newer.name);
    const cards = within(screen.getByRole("region", { name: "我的作品" })).getAllByRole("article");
    expect(cards.map((card) => within(card).getAllByRole("button")[0].getAttribute("aria-label"))).toEqual([
      newer.name,
      older.name,
    ]);
  });

  it("uses the draft's frame from this tab when the server keeps no thumbnail", async () => {
    server.use(
      http.put("/api/v1/videocut/projects/{projectId}/files/{fileId}/thumbnail", ({ response }) =>
        response(413).json({ error: { code: "storage_full", message: "reserve" } }),
      ),
    );
    const { project } = fake.create("k", [ready("a.mov"), ready("b.mov")]);
    const urls = vi.spyOn(URL, "createObjectURL");
    onTestFinished(() => urls.mockRestore());
    localImport.rechoose(project, [video("a.mov"), video("b.mov")]);
    render(<VideoCutPanel poll={40} />);
    const card = await button(project.name);
    // The first import supplies the cover (lib/cover.ts).
    await waitFor(() => {
      const url = card.querySelector("img")?.getAttribute("src");
      const frame = localImport.getSnapshot().entries.find((entry) => entry.file.name === "a.mov")?.frame;
      expect(url).toMatch(/^blob:/);
      expect(urls.mock.calls.some(([blob], i) => blob === frame && urls.mock.results[i]?.value === url)).toBe(true);
    });
    await act(async () => localImport.clear());
    expect(card.querySelector("img")).toBeNull();
  });
});
