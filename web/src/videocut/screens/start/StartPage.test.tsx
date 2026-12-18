import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { WindowFullscreenContext } from "../../../desktop/windowFullscreen";
import { http, server } from "../../../test/server";
import { SAMPLE_ID, VenusFake } from "../../mocks/fake";
import { videocutHandlers } from "../../mocks/handlers";
import { localImport } from "../../model/localImport";
import { venusUpload } from "../../model/venusUpload";
import { VideoCutPanel } from "../../VideoCutPanel";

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

// drop drops files on the import panel, as from the system's file manager.
function drop(files: File[], items: Pick<DataTransferItem, "kind" | "webkitGetAsEntry">[] = []) {
  const target = within(screen.getByRole("region", { name: "导入" })).getByRole("button", { name: /选择视频|下一步/ })
    .parentElement as HTMLElement;
  fireEvent.drop(target.closest("[class*=dropTarget]") ?? target, {
    dataTransfer: { types: ["Files"], items, files },
  });
}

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

function heldRequest() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

let fake: VenusFake;
let startUpload: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  fake = new VenusFake({ advanceOnRead: false });
  server.use(...videocutHandlers(fake, http));
  // A project generated in another tab is uploaded from this one when it
  // has the files: venusUpload's, tested there.
  startUpload = vi.spyOn(venusUpload, "start").mockImplementation(() => undefined);
});

afterEach(() => {
  localImport.clear();
  reading.held.clear();
  startUpload.mockRestore();
});

describe("the start page", () => {
  it("ends the window's full screen from the top bar, there only while it is full (交叉评审 #1076)", async () => {
    const toggle = vi.fn();
    const panel = (full: boolean) => (
      <WindowFullscreenContext.Provider value={{ full, toggle }}>
        <VideoCutPanel poll={30} />
      </WindowFullscreenContext.Provider>
    );
    const { rerender } = render(panel(false));
    await screen.findByText("把这趟旅行的视频拖到这里");
    expect(screen.queryByRole("button", { name: "退出全屏" })).toBeNull();
    rerender(panel(true));
    await userEvent.click(within(screen.getByRole("banner")).getByRole("button", { name: "退出全屏" }));
    expect(toggle).toHaveBeenCalledOnce();
    // A project's page has it too.
    await userEvent.click(await screen.findByRole("button", { name: "示例" }));
    expect(
      await within(await screen.findByRole("banner")).findByRole("button", { name: "退出全屏" }),
    ).toBeInTheDocument();
  });

  it("reads the files dropped, makes a project of them on 下一步 and keeps the list (M2-1, M2-2)", async () => {
    render(<VideoCutPanel poll={30} />);
    await screen.findByText("把这趟旅行的视频拖到这里");
    drop([video("a.mov"), video("b.mov"), video("c.mkv")]);
    expect(await screen.findByText("跳过1个不支持的文件")).toBeInTheDocument();
    const panel = screen.getByRole("region", { name: "导入" });
    await waitFor(() => expect(within(panel).getAllByText("已导入")).toHaveLength(2));
    expect(within(panel).getByText("2段")).toBeInTheDocument();
    expect(within(panel).getByText("0:16·11-02·1天")).toBeInTheDocument();
    expect(within(panel).getByText("2段已就绪")).toBeInTheDocument();
    await userEvent.click(within(panel).getByRole("button", { name: "下一步" }));
    // The prepare page, of a project made of the list.
    expect(await screen.findByRole("region", { name: "按天概览" })).toBeInTheDocument();
    const [made] = fake.list().items;
    expect(made).toMatchObject({ state: "pending", fileCount: 2, filesRead: 2 });
    await userEvent.click(screen.getByRole("button", { name: "返回" }));
    const back = await screen.findByRole("region", { name: "导入" });
    expect(within(back).getByText("2段")).toBeInTheDocument();
    expect(within(back).getAllByText("已导入")).toHaveLength(2);
  });

  it("has 选择文件夹 right under 选择视频, each opening its own picker (M2-1, 用户 12-16)", async () => {
    // A browser that picks folders.
    Object.defineProperty(HTMLInputElement.prototype, "webkitdirectory", { configurable: true, value: false });
    // Each picker opened: whether it was the folder's.
    const opened: boolean[] = [];
    const click = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(function (this: HTMLInputElement) {
      opened.push(this.hasAttribute("webkitdirectory"));
    });
    onTestFinished(() => {
      click.mockRestore();
      delete (HTMLInputElement.prototype as { webkitdirectory?: boolean }).webkitdirectory;
      // The videos' picker waits in the page until a file is chosen (chooseFiles).
      for (const input of document.querySelectorAll("body > input[type=file]")) input.remove();
    });
    render(<VideoCutPanel poll={30} />);
    const words = await screen.findByText("把这趟旅行的视频拖到这里");
    const panel = within(screen.getByRole("region", { name: "导入" }));
    const videos = panel.getByRole("button", { name: "选择视频" });
    const folder = panel.getByRole("button", { name: "选择文件夹" });
    expect(videos.nextElementSibling).toBe(folder);
    await userEvent.click(folder);
    expect(opened).toEqual([true]);
    await userEvent.click(videos);
    expect(opened).toEqual([true, false]);
    // Anywhere else on the empty panel opens the videos' picker (PRD M2-1 点任意处).
    await userEvent.click(words);
    expect(opened).toEqual([true, false, false]);
  });

  it("offers no 选择文件夹 where the browser cannot pick a folder (iOS Safari, 交叉评审)", async () => {
    // jsdom has no webkitdirectory, as iOS Safari.
    render(<VideoCutPanel poll={30} />);
    await screen.findByText("把这趟旅行的视频拖到这里");
    expect(screen.queryByRole("button", { name: "选择文件夹" })).toBeNull();
    expect(screen.queryByLabelText("选择文件夹")).toBeNull();
  });

  it("offers no 选择文件夹 on Android, whose Chrome has webkitdirectory and picks files only (交叉评审)", async () => {
    Object.defineProperty(HTMLInputElement.prototype, "webkitdirectory", { configurable: true, value: false });
    Object.defineProperty(navigator, "userAgent", {
      configurable: true,
      value: "Mozilla/5.0 (Linux; Android 15) Chrome/140",
    });
    onTestFinished(() => {
      delete (HTMLInputElement.prototype as { webkitdirectory?: boolean }).webkitdirectory;
      delete (navigator as { userAgent?: string }).userAgent;
    });
    render(<VideoCutPanel poll={30} />);
    await screen.findByText("把这趟旅行的视频拖到这里");
    expect(screen.queryByRole("button", { name: "选择文件夹" })).toBeNull();
  });

  it("reads every file of a folder chosen with 选择文件夹, as a dropped folder (M2-1, 用户 12-11)", async () => {
    // A browser that picks folders.
    Object.defineProperty(HTMLInputElement.prototype, "webkitdirectory", { configurable: true, value: false });
    onTestFinished(() => {
      delete (HTMLInputElement.prototype as { webkitdirectory?: boolean }).webkitdirectory;
    });
    render(<VideoCutPanel poll={30} />);
    await screen.findByText("把这趟旅行的视频拖到这里");
    const panel = screen.getByRole("region", { name: "导入" });
    expect(within(panel).getByRole("button", { name: "选择文件夹" })).toBeInTheDocument();
    const chosen = screen.getByLabelText<HTMLInputElement>("选择文件夹");
    expect(chosen).toHaveAttribute("webkitdirectory");
    // The system's own files are not counted as unsupported ones (交叉评审).
    const system = [video(".DS_Store"), video("._a.mov"), video("Thumbs.db")];
    await userEvent.upload(chosen, [video("a.mov"), video("b.mp4"), video("notes.txt"), ...system], {
      applyAccept: false,
    });
    expect(await screen.findByText("跳过1个不支持的文件")).toBeInTheDocument();
    await waitFor(() => expect(within(panel).getAllByText("已导入")).toHaveLength(2));
    // The list offers it again, to add another folder.
    expect(within(panel).getByRole("button", { name: "选择文件夹" })).toBeInTheDocument();
  });

  it("closes the old import list so the member can start a separate project (M2-2)", async () => {
    render(<VideoCutPanel poll={30} />);
    await screen.findByText("把这趟旅行的视频拖到这里");
    const panel = within(screen.getByRole("region", { name: "导入" }));
    drop([video("a.mov")]);
    await waitFor(() => expect(panel.getByRole("button", { name: "下一步" })).toBeEnabled());
    expect(panel.queryByRole("button", { name: "关闭" })).not.toBeInTheDocument();
    await userEvent.click(panel.getByRole("button", { name: "下一步" }));

    const portrait = await screen.findByRole("radio", { name: "竖屏 9:16" });
    const [original] = fake.list().items;
    await userEvent.click(portrait);
    await waitFor(() => expect(fake.project(original.id).settings.aspect).toBe("9:16"));
    await userEvent.click(screen.getByRole("button", { name: "返回" }));

    const back = within(await screen.findByRole("region", { name: "导入" }));
    expect(await back.findByText(original.name)).toBeInTheDocument();
    expect(back.getByText("a.mov")).toBeInTheDocument();
    await userEvent.click(back.getByRole("button", { name: "关闭" }));
    expect(back.getByText("把这趟旅行的视频拖到这里")).toBeInTheDocument();
    expect(back.queryByText("a.mov")).not.toBeInTheDocument();
    expect(await screen.findByRole("button", { name: original.name })).toBeInTheDocument();

    drop([video("b.mov")]);
    await waitFor(() => expect(back.getByRole("button", { name: "下一步" })).toBeEnabled());
    await userEvent.click(back.getByRole("button", { name: "下一步" }));
    await screen.findByRole("region", { name: "按天概览" });
    const projects = fake.list().items.filter(({ id }) => id !== SAMPLE_ID);
    expect(projects).toHaveLength(2);
    const [newProject] = projects.filter(({ id }) => id !== original.id);
    expect(fake.project(newProject.id).files.map(({ name }) => name)).toEqual(["b.mov"]);

    await userEvent.click(screen.getByRole("button", { name: "返回" }));
    await userEvent.click(await screen.findByRole("button", { name: original.name }));
    expect(await screen.findByRole("checkbox", { name: "勾选 a.mov" })).toBeChecked();
    expect(await screen.findByRole("radio", { name: "竖屏 9:16" })).toBeChecked();
    expect(fake.project(original.id).files.map(({ name }) => name)).toEqual(["a.mov"]);
  });

  it("does not import a folder into the new list after its original panel was closed (M2-2)", async () => {
    render(<VideoCutPanel poll={30} />);
    await screen.findByText("把这趟旅行的视频拖到这里");
    drop([video("a.mov")]);
    const next = await screen.findByRole("button", { name: "下一步" });
    await waitFor(() => expect(next).toBeEnabled());
    await userEvent.click(next);
    await screen.findByRole("region", { name: "按天概览" });
    await userEvent.click(screen.getByRole("button", { name: "返回" }));

    const finishScan = dropSlowFolder("late.mov");
    await userEvent.click(screen.getByRole("button", { name: "关闭" }));
    drop([video("b.mov")]);
    await screen.findByText("b.mov");
    await finishScan();
    const panel = within(screen.getByRole("region", { name: "导入" }));
    expect(panel.getByText("1段")).toBeInTheDocument();
    expect(panel.queryByText("late.mov")).not.toBeInTheDocument();
  });

  it("adds a folder to the same list after 下一步 binds it to a project (M2-2)", async () => {
    render(<VideoCutPanel poll={30} />);
    await screen.findByText("把这趟旅行的视频拖到这里");
    drop([video("a.mov")]);
    const next = await screen.findByRole("button", { name: "下一步" });
    await waitFor(() => expect(next).toBeEnabled());
    const finishScan = dropSlowFolder("late.mov");
    await userEvent.click(next);
    await screen.findByRole("region", { name: "按天概览" });
    const [made] = fake.list().items;

    await finishScan();
    await waitFor(() => expect(fake.project(made.id).files.map(({ name }) => name)).toEqual(["a.mov", "late.mov"]));
  });

  it("discards a folder scanned for the original draft even after another unbound draft opens (M2-2)", async () => {
    render(<VideoCutPanel poll={30} />);
    await screen.findByText("把这趟旅行的视频拖到这里");
    drop([video("a.mov")]);
    const next = await screen.findByRole("button", { name: "下一步" });
    await waitFor(() => expect(next).toBeEnabled());
    const finishScan = dropSlowFolder("late.mov");
    await userEvent.click(next);
    await screen.findByRole("region", { name: "按天概览" });
    await userEvent.click(screen.getByRole("button", { name: "返回" }));
    await userEvent.click(await screen.findByRole("button", { name: "关闭" }));
    drop([video("b.mov")]);
    await screen.findByText("b.mov");

    await finishScan();
    const panel = within(screen.getByRole("region", { name: "导入" }));
    expect(panel.getByText("1段")).toBeInTheDocument();
    expect(panel.queryByText("late.mov")).not.toBeInTheDocument();
  });

  it("keeps the first selected thumbnail through a reload without sending any original video", async () => {
    const initial = render(<VideoCutPanel poll={30} />);
    await screen.findByText("把这趟旅行的视频拖到这里");
    drop([video("a.mov"), video("earlier.mov")]);
    await screen.findByText("2段已就绪");
    await userEvent.click(screen.getByRole("button", { name: "下一步" }));
    await screen.findByRole("region", { name: "按天概览" });

    await waitFor(() => expect(fake.list().items[0].coverFileId).toBeDefined());
    const [work] = fake.list().items;
    const [later, earlier] = fake.project(work.id).files;
    await waitFor(() => expect(fake.project(work.id).files[0].hasThumbnail).toBe(true));
    expect(earlier.hasThumbnail).toBe(true);
    expect(work.coverFileId).toBe(earlier.id);
    expect(startUpload).not.toHaveBeenCalled();

    initial.unmount();
    localImport.clear();
    render(<VideoCutPanel poll={30} />);
    const card = await screen.findByRole("button", { name: work.name });
    const earlierThumbnail = `/files/${encodeURIComponent(earlier.id)}/thumbnail`;
    const laterThumbnail = `/files/${encodeURIComponent(later.id)}/thumbnail`;
    expect(card.querySelector("img")?.getAttribute("src")).toContain(earlierThumbnail);
    await userEvent.click(card);
    const overview = await screen.findByRole("region", { name: "按天概览" });
    expect(overview.querySelector(`img[src$="${earlierThumbnail}"]`)).toBeInTheDocument();
    await userEvent.click(within(overview).getByRole("checkbox", { name: "勾选 earlier.mov" }));
    await waitFor(() => expect(fake.list().items[0].coverFileId).toBe(later.id));
    await userEvent.click(screen.getByRole("button", { name: "返回" }));
    await waitFor(() => {
      const updated = screen.getByRole("button", { name: work.name });
      expect(updated.querySelector("img")?.getAttribute("src")).toContain(laterThumbnail);
    });
  });

  it("uses the selected draft frame from this tab when the server skips thumbnails", async () => {
    server.use(
      http.put("/api/v1/videocut/projects/{projectId}/files/{fileId}/thumbnail", ({ response }) =>
        response(413).json({ error: { code: "storage_full", message: "reserve" } }),
      ),
    );
    const urls = vi.spyOn(URL, "createObjectURL");
    try {
      render(<VideoCutPanel poll={30} />);
      await screen.findByText("把这趟旅行的视频拖到这里");
      drop([video("a.mov"), video("earlier.mov")]);
      await screen.findByText("2段已就绪");
      await userEvent.click(screen.getByRole("button", { name: "下一步" }));
      await screen.findByRole("region", { name: "按天概览" });
      const earlierFrame = localImport.getSnapshot().entries.find((entry) => entry.file.name === "earlier.mov")?.frame;
      expect(earlierFrame).toBeDefined();
      const [work] = fake.list().items;
      expect(work.coverFileId).toBeUndefined();
      expect(work.coverAssetId).toBeUndefined();
      await userEvent.click(screen.getByRole("button", { name: "返回" }));
      const card = await screen.findByRole("button", { name: work.name });
      await waitFor(() => {
        const url = card.querySelector("img")?.getAttribute("src");
        expect(url).toMatch(/^blob:/);
        expect(urls.mock.calls.some(([blob], i) => blob === earlierFrame && urls.mock.results[i]?.value === url)).toBe(
          true,
        );
      });
      await act(async () => localImport.clear());
      expect(card.querySelector("img")).toBeNull();
    } finally {
      urls.mockRestore();
    }
  });

  it("opens the prepare page once one file is read, the rest read there (读了一部分就能进准备页)", async () => {
    reading.held.add("b.mov");
    render(<VideoCutPanel poll={30} />);
    await screen.findByText("把这趟旅行的视频拖到这里");
    drop([video("a.mov"), video("b.mov")]);
    const panel = screen.getByRole("region", { name: "导入" });
    const next = await within(panel).findByRole("button", { name: "下一步" });
    await waitFor(() => expect(next).toBeEnabled());
    expect(within(panel).getByText("导入1/2")).toBeInTheDocument();
    await userEvent.click(next);
    await screen.findByRole("region", { name: "按天概览" });
    expect(fake.list().items[0]).toMatchObject({ state: "importing", filesRead: 1, fileCount: 2 });
    for (const go of reading.waiting.splice(0)) go();
    await waitFor(() => expect(fake.list().items[0]).toMatchObject({ state: "pending", filesRead: 2 }));
  });

  it("accepts an in-flight folder scan after the last draft clip is removed before Next (M2-2)", async () => {
    render(<VideoCutPanel poll={30} />);
    await screen.findByText("把这趟旅行的视频拖到这里");
    drop([video("remove.mov")]);
    const go = await screen.findByRole("button", { name: "去掉 remove.mov" });
    const finishScan = dropSlowFolder("new.mov");

    await userEvent.click(go);
    expect(screen.getByText("把这趟旅行的视频拖到这里")).toBeInTheDocument();
    await finishScan();
    expect(await screen.findByText("new.mov")).toBeInTheDocument();
  });

  it.each(["success", "failure"])(
    "lets the new list go next before an abandoned list returns %s (M2-2)",
    async (oldResult) => {
      const pending = heldRequest();
      const create = vi.spyOn(localImport, "create");
      let firstAsked = false;
      let secondAsked = false;
      server.use(
        http.post("/api/v1/videocut/projects", async ({ request, response }) => {
          const { files, requestKey } = await request.json();
          if (files.some((file) => file.name === "old.mov")) {
            firstAsked = true;
            await pending.promise;
            if (oldResult === "failure") return response(409).json({ error: { code: "conflict", message: "x" } });
          } else {
            secondAsked = true;
          }
          return response(201).json(fake.create(requestKey, files).project);
        }),
      );
      render(<VideoCutPanel poll={30} />);
      await screen.findByText("把这趟旅行的视频拖到这里");
      drop([video("old.mov")]);
      const next = await screen.findByRole("button", { name: "下一步" });
      try {
        await waitFor(() => expect(next).toBeEnabled());
        await userEvent.click(next);
        await waitFor(() => expect(firstAsked).toBe(true));
        await userEvent.click(screen.getByRole("button", { name: "去掉 old.mov" }));
        drop([video("new.mov")]);
        const newNext = await screen.findByRole("button", { name: "下一步" });
        await waitFor(() => expect(newNext).toBeEnabled());
        await userEvent.click(newNext);
        await screen.findByRole("checkbox", { name: "勾选 new.mov" });
        expect(secondAsked).toBe(true);
      } finally {
        await act(async () => {
          pending.resolve();
          if (create.mock.results[0]) await Promise.allSettled([create.mock.results[0].value]);
        });
        create.mockRestore();
      }
      await waitFor(() => {
        const works = fake.list().items.filter(({ id }) => id !== SAMPLE_ID);
        expect(works).toHaveLength(1);
        expect(fake.project(works[0].id).files.map(({ name }) => name)).toEqual(["new.mov"]);
      });
      expect(screen.queryByText("没能建好作品，请重试")).not.toBeInTheDocument();
    },
  );

  it("retries the new Next if an abandoned request temporarily holds the last project slot (M2-2)", async () => {
    const pending = heldRequest();
    let oldId: string | undefined;
    let newRequests = 0;
    server.use(
      http.post("/api/v1/videocut/projects", async ({ request, response }) => {
        const { files, requestKey } = await request.json();
        if (files.some((file) => file.name === "old.mov")) {
          const project = fake.create(requestKey, files).project;
          oldId = project.id;
          await pending.promise;
          return response(201).json(project);
        }
        newRequests++;
        if (fake.list().items.some(({ id }) => id === oldId)) {
          return response(422).json({ error: { code: "too_many_projects", message: "x" } });
        }
        return response(201).json(fake.create(requestKey, files).project);
      }),
    );
    render(<VideoCutPanel poll={30} />);
    await screen.findByText("把这趟旅行的视频拖到这里");
    drop([video("old.mov")]);
    const next = await screen.findByRole("button", { name: "下一步" });
    try {
      await waitFor(() => expect(next).toBeEnabled());
      await userEvent.click(next);
      await waitFor(() => expect(oldId).toBeDefined());
      await userEvent.click(screen.getByRole("button", { name: "去掉 old.mov" }));
      drop([video("new.mov")]);
      const newNext = await screen.findByRole("button", { name: "下一步" });
      await waitFor(() => expect(newNext).toBeEnabled());
      await userEvent.click(newNext);
      await waitFor(() => expect(newRequests).toBe(1));
    } finally {
      await act(async () => pending.resolve());
    }
    expect(await screen.findByRole("checkbox", { name: "勾选 new.mov" })).toBeChecked();
    expect(newRequests).toBe(2);
  });

  it("does not reopen a project if its old list is closed while Next finishes a removal (M2-2)", async () => {
    const creating = heldRequest();
    const removing = heldRequest();
    const create = vi.spyOn(localImport, "create");
    let requestSent = false;
    let removalSent = false;
    server.use(
      http.post("/api/v1/videocut/projects", async ({ request, response }) => {
        const { files, requestKey } = await request.json();
        requestSent = true;
        await creating.promise;
        return response(201).json(fake.create(requestKey, files).project);
      }),
      http.delete("/api/v1/videocut/projects/{projectId}/files/{fileId}", async ({ params, response }) => {
        removalSent = true;
        await removing.promise;
        const left = fake.removeFile(params.projectId, params.fileId);
        return left ? response(200).json(left) : response(204).empty();
      }),
    );
    render(<VideoCutPanel poll={30} />);
    await screen.findByText("把这趟旅行的视频拖到这里");
    drop([video("keep.mov"), video("remove.mov")]);
    const next = await screen.findByRole("button", { name: "下一步" });
    try {
      await waitFor(() => expect(next).toBeEnabled());
      await userEvent.click(next);
      await waitFor(() => expect(requestSent).toBe(true));
      await userEvent.click(screen.getByRole("button", { name: "去掉 remove.mov" }));
      await act(async () => creating.resolve());
      await waitFor(() => expect(removalSent).toBe(true));
      await userEvent.click(await screen.findByRole("button", { name: "关闭" }));
      drop([video("new.mov")]);
      await screen.findByText("new.mov");
    } finally {
      await act(async () => {
        creating.resolve();
        removing.resolve();
        if (create.mock.results[0]) await Promise.allSettled([create.mock.results[0].value]);
      });
      create.mockRestore();
    }
    const [saved] = fake.list().items.filter(({ id }) => id !== SAMPLE_ID);
    await waitFor(() => expect(fake.project(saved.id).files.map(({ name }) => name)).toEqual(["keep.mov"]));
    const panel = within(screen.getByRole("region", { name: "导入" }));
    expect(panel.getByText("new.mov")).toBeInTheDocument();
  });

  it("can still close the original project after removing the only clip held in this tab (M2-2)", async () => {
    render(<VideoCutPanel poll={30} />);
    await screen.findByText("把这趟旅行的视频拖到这里");
    drop([video("a.mov")]);
    const next = await screen.findByRole("button", { name: "下一步" });
    await waitFor(() => expect(next).toBeEnabled());
    await userEvent.click(next);
    await screen.findByRole("checkbox", { name: "勾选 a.mov" });
    const [old] = fake.list().items.filter(({ id }) => id !== SAMPLE_ID);
    fake.addFiles(old.id, [
      {
        name: "other-tab.mov",
        size: 10,
        modifiedAt: new Date(modified).toISOString(),
        read: true,
        duration: 8,
        width: 1920,
        height: 1080,
        takenAt: "2026-11-02T20:00:00+08:00",
      },
    ]);
    await userEvent.click(screen.getByRole("button", { name: "返回" }));
    await userEvent.click(await screen.findByRole("button", { name: "去掉 a.mov" }));
    const panel = within(screen.getByRole("region", { name: "导入" }));
    await waitFor(() => expect(panel.queryByText("a.mov")).not.toBeInTheDocument());
    expect(panel.getByText(old.name)).toBeInTheDocument();
    await userEvent.click(panel.getByRole("button", { name: "关闭" }));
    expect(await panel.findByText("把这趟旅行的视频拖到这里")).toBeInTheDocument();
    expect(fake.project(old.id).files.map(({ name }) => name)).toEqual(["other-tab.mov"]);
  });

  it.each(["deleted", "new"] as const)("settles a late removal while the %s project is open (M2-2)", async (opened) => {
    const removing = heldRequest();
    let removalSent = false;
    server.use(
      http.delete("/api/v1/videocut/projects/{projectId}/files/{fileId}", async ({ params, response }) => {
        removalSent = true;
        await removing.promise;
        const left = fake.removeFile(params.projectId, params.fileId);
        return left ? response(200).json(left) : response(204).empty();
      }),
    );
    render(<VideoCutPanel poll={30} />);
    await screen.findByText("把这趟旅行的视频拖到这里");
    drop([video("old.mov")]);
    const next = await screen.findByRole("button", { name: "下一步" });
    await waitFor(() => expect(next).toBeEnabled());
    await userEvent.click(next);
    await screen.findByRole("checkbox", { name: "勾选 old.mov" });
    const [old] = fake.list().items.filter(({ id }) => id !== SAMPLE_ID);
    try {
      await userEvent.click(screen.getByRole("button", { name: "返回" }));
      await userEvent.click(await screen.findByRole("button", { name: "去掉 old.mov" }));
      await waitFor(() => expect(removalSent).toBe(true));
      await userEvent.click(screen.getByRole("button", { name: "关闭" }));
      if (opened === "deleted") {
        await userEvent.click(await screen.findByRole("button", { name: old.name }));
        expect(await screen.findByRole("checkbox", { name: "勾选 old.mov" })).toBeChecked();
      } else {
        drop([video("new.mov")]);
        const newNext = await screen.findByRole("button", { name: "下一步" });
        await waitFor(() => expect(newNext).toBeEnabled());
        await userEvent.click(newNext);
        expect(await screen.findByRole("checkbox", { name: "勾选 new.mov" })).toBeChecked();
      }
    } finally {
      await act(async () => removing.resolve());
    }
    await waitFor(() => expect(fake.list().items.some(({ id }) => id === old.id)).toBe(false));
    if (opened === "deleted") await screen.findByText("把这趟旅行的视频拖到这里");
    else expect(screen.getByRole("checkbox", { name: "勾选 new.mov" })).toBeChecked();
  });

  it("takes files off the list with ×, out of the project after 下一步, and adds more to it (M2-1, M2-2)", async () => {
    render(<VideoCutPanel poll={30} />);
    await screen.findByText("把这趟旅行的视频拖到这里");
    drop([video("a.mov"), video("b.mov"), video("c.mov")]);
    const panel = screen.getByRole("region", { name: "导入" });
    await waitFor(() => expect(within(panel).getAllByText("已导入")).toHaveLength(3));
    await userEvent.click(within(panel).getByRole("button", { name: "去掉 c.mov" }));
    expect(within(panel).getByText("2段")).toBeInTheDocument();

    await userEvent.click(within(panel).getByRole("button", { name: "下一步" }));
    await screen.findByRole("region", { name: "按天概览" });
    await userEvent.click(screen.getByRole("button", { name: "返回" }));
    const back = await screen.findByRole("region", { name: "导入" });
    const remove = within(back).getByRole("button", { name: "去掉 b.mov" });
    await waitFor(() => expect(remove).toBeEnabled());
    // × asks once while its answer is on the way: a second ask would find
    // the file gone and say it could not remove it.
    let removals = 0;
    let answer = () => {};
    const answered = new Promise<void>((go) => (answer = go));
    server.use(
      http.delete("/api/v1/videocut/projects/{projectId}/files/{fileId}", async ({ params, response }) => {
        removals += 1;
        await answered;
        const left = fake.removeFile(params.projectId, params.fileId);
        return left ? response(200).json(left) : response(204).empty();
      }),
    );
    await userEvent.click(remove);
    await userEvent.click(remove);
    answer();
    await waitFor(() => expect(within(back).getByText("1段")).toBeInTheDocument());
    expect(removals).toBe(1);
    expect(screen.queryByText("没能去掉这段，请重试")).not.toBeInTheDocument();
    expect(fake.list().items[0]).toMatchObject({ fileCount: 1 });

    // 继续选择 adds to the project, not to a new list.
    drop([video("d.mov")]);
    await waitFor(() => expect(fake.list().items[0]).toMatchObject({ fileCount: 2, filesRead: 2 }));
    expect(within(back).getByText("2段")).toBeInTheDocument();
    expect(fake.list().items.filter((item) => item.id !== SAMPLE_ID)).toHaveLength(1);
  });

  it("tells when × fails, and keeps the file", async () => {
    render(<VideoCutPanel poll={30} />);
    await screen.findByText("把这趟旅行的视频拖到这里");
    drop([video("a.mov"), video("b.mov")]);
    const panel = screen.getByRole("region", { name: "导入" });
    await waitFor(() => expect(within(panel).getAllByText("已导入")).toHaveLength(2));
    await userEvent.click(within(panel).getByRole("button", { name: "下一步" }));
    await screen.findByRole("region", { name: "按天概览" });
    await userEvent.click(screen.getByRole("button", { name: "返回" }));
    const back = await screen.findByRole("region", { name: "导入" });
    server.use(
      http.delete("/api/v1/videocut/projects/{projectId}/files/{fileId}", ({ response }) =>
        response(403).json({ error: { code: "forbidden", message: "x" } }),
      ),
    );
    const remove = within(back).getByRole("button", { name: "去掉 b.mov" });
    await waitFor(() => expect(remove).toBeEnabled());
    await userEvent.click(remove);
    expect(await screen.findByText("没能去掉这段，请重试")).toBeInTheDocument();
    expect(within(back).getByText("2段")).toBeInTheDocument();
  });

  it("says × is too late once the project is generated, and lets the list go", async () => {
    render(<VideoCutPanel poll={60_000} />);
    await screen.findByText("把这趟旅行的视频拖到这里");
    drop([video("a.mov"), video("b.mov")]);
    const panel = screen.getByRole("region", { name: "导入" });
    await waitFor(() => expect(within(panel).getAllByText("已导入")).toHaveLength(2));
    await userEvent.click(within(panel).getByRole("button", { name: "下一步" }));
    await screen.findByRole("region", { name: "按天概览" });
    const [made] = fake.list().items;
    await userEvent.click(screen.getByRole("button", { name: "返回" }));
    const back = await screen.findByRole("region", { name: "导入" });
    // Generated in another tab: this one has not read it again yet.
    fake.generate(made.id, "g");
    await userEvent.click(within(back).getByRole("button", { name: "去掉 b.mov" }));
    expect(await screen.findByText("作品已开始生成，不能再去掉")).toBeInTheDocument();
    expect(screen.queryByText("没能去掉这段，请重试")).not.toBeInTheDocument();
    expect(await within(back).findByText("把这趟旅行的视频拖到这里")).toBeInTheDocument();
    // The tab that generated the project owns its upload.
    expect(startUpload).not.toHaveBeenCalled();
  });

  it("keeps the project's list through a failed read and empties once it is generated (M2-2)", async () => {
    render(<VideoCutPanel poll={30} />);
    await screen.findByText("把这趟旅行的视频拖到这里");
    drop([video("a.mov")]);
    const panel = screen.getByRole("region", { name: "导入" });
    await waitFor(() => expect(within(panel).getByText("1段已就绪")).toBeInTheDocument());
    await userEvent.click(within(panel).getByRole("button", { name: "下一步" }));
    await screen.findByRole("region", { name: "按天概览" });
    const [made] = fake.list().items;
    await userEvent.click(screen.getByRole("button", { name: "返回" }));
    const back = await screen.findByRole("region", { name: "导入" });

    // A read that fails may succeed the next time: the list stays. The
    // third failed read comes after the query has given up once (its one
    // retry), so the panel has seen the error by then.
    let failed = 0;
    server.use(
      http.get("/api/v1/videocut/projects/{projectId}", ({ response }) => {
        failed += 1;
        return response(503).json({ error: { code: "videocut_unavailable", message: "x" } });
      }),
    );
    await waitFor(() => expect(failed).toBeGreaterThanOrEqual(3), { timeout: 5_000 });
    expect(within(back).getByText("1段")).toBeInTheDocument();
    server.resetHandlers();
    server.use(...videocutHandlers(fake, http));

    // Generated, the project is no longer the list's.
    fake.generate(made.id, "g");
    expect(await within(back).findByText("把这趟旅行的视频拖到这里")).toBeInTheDocument();
  });

  it("adds as many as the project's count on the server leaves room for, files another tab added counted (继续选择)", async () => {
    render(<VideoCutPanel poll={30} />);
    await screen.findByText("把这趟旅行的视频拖到这里");
    drop([video("a.mov")]);
    const next = await within(screen.getByRole("region", { name: "导入" })).findByRole("button", { name: "下一步" });
    await waitFor(() => expect(next).toBeEnabled());
    await userEvent.click(next);
    await screen.findByRole("region", { name: "按天概览" });
    await userEvent.click(screen.getByRole("button", { name: "返回" }));
    await screen.findByRole("region", { name: "导入" });
    const [made] = fake.list().items;
    // Another tab added 198 more.
    fake.addFiles(
      made.id,
      Array.from({ length: 198 }, (_, i) => ({
        name: `other-${i}.mov`,
        size: 10,
        modifiedAt: new Date(modified).toISOString(),
        read: true,
        duration: 8,
        width: 1920,
        height: 1080,
      })),
    );
    // The panel reads its project again before more are chosen.
    let reads = 0;
    const read = ({ request }: { request: Request }) => {
      if (request.method === "GET" && new URL(request.url).pathname.endsWith(encodeURIComponent(made.id))) reads += 1;
    };
    server.events.on("response:mocked", read);
    await waitFor(() => expect(reads).toBeGreaterThanOrEqual(2));
    server.events.removeListener("response:mocked", read);
    drop([video("b.mov"), video("c.mov")]);
    expect(await screen.findByText("已取前200段")).toBeInTheDocument();
    await waitFor(() => expect(fake.project(made.id).fileCount).toBe(200));
  });

  it("says what it left of a drop: past 4 GiB, other formats and past 200 (不支持的格式和超限)", async () => {
    render(<VideoCutPanel poll={30} />);
    await screen.findByText("把这趟旅行的视频拖到这里");
    const huge = video("huge.mp4");
    Object.defineProperty(huge, "size", { value: 5 * 1024 ** 3 });
    const many = Array.from({ length: 204 }, (_, i) => video(`${i}.mp4`));
    drop([...many.slice(0, 100), huge, video("x.mkv"), video("y.mkv"), ...many.slice(100)]);
    expect(await screen.findByText("跳过1个超过4 GB的文件")).toBeInTheDocument();
    expect(screen.getByText("跳过2个不支持的文件")).toBeInTheDocument();
    expect(screen.getByText("已取前200段")).toBeInTheDocument();
    expect(within(screen.getByRole("region", { name: "导入" })).getByText("200段")).toBeInTheDocument();
  });

  it("asks to delete some first when the member keeps 999 projects already (作品已满)", async () => {
    const kept = { name: "kept.mov", size: 1000, modifiedAt: "2026-11-20T08:00:00Z", read: true, duration: 8 };
    for (let i = 0; i < 999; i++) fake.create(`kept-${i}`, [kept]);
    render(<VideoCutPanel poll={30} />);
    await screen.findByText("把这趟旅行的视频拖到这里");
    drop([video("a.mov")]);
    const panel = screen.getByRole("region", { name: "导入" });
    const next = await within(panel).findByRole("button", { name: "下一步" });
    await waitFor(() => expect(next).toBeEnabled());
    await userEvent.click(next);
    expect(await screen.findByText("作品已满999个，请先删除一些不要的作品")).toBeInTheDocument();
    // Still on the start page, the list kept for after deleting some.
    expect(within(panel).getByText("1段")).toBeInTheDocument();
  });

  it("shows the projects newest first with their state, the sample last, and deletes one after asking (M1-1, M1-2)", async () => {
    const older = fake.create("k1", [
      { name: "a.mp4", size: 1, modifiedAt: "2026-11-20T08:00:00Z", read: true },
    ]).project;
    const newer = fake.create("k2", [
      { name: "b.mp4", size: 1, modifiedAt: "2026-11-20T08:00:00Z", read: false },
    ]).project;
    fake.generate(older.id, "g");
    render(<VideoCutPanel poll={30} />);
    const works = await screen.findByRole("region", { name: "作品" });
    await waitFor(() =>
      expect(
        within(works)
          .getAllByRole("button", { name: /./ })
          .filter((b) => b.getAttribute("aria-describedby")),
      ).toHaveLength(3),
    );
    const cards = within(works)
      .getAllByRole("button")
      .filter((button) => button.getAttribute("aria-describedby"));
    // The generated one changed last; the sample is last.
    expect(cards.map((card) => card.getAttribute("aria-describedby"))).toEqual([
      `state-${older.id}`,
      `state-${newer.id}`,
      `state-${SAMPLE_ID}`,
    ]);
    expect(cards[0]).toHaveAccessibleDescription("上传中 0/1");
    expect(cards[1]).toHaveAccessibleDescription("导入中 0/1");
    expect(cards[2]).toHaveAccessibleDescription("已完成 · 0:30");

    const remove = within(cards[0].closest("article") as HTMLElement).getByRole("button", { name: "删除" });
    await userEvent.click(remove);
    // × in the head closes it and deletes nothing (the prototype's #dlg-del).
    await userEvent.click(
      within(await screen.findByRole("alertdialog", { name: "删除作品" })).getByRole("button", { name: "关闭" }),
    );
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(fake.list().items.map((item) => item.id)).toEqual([older.id, newer.id, SAMPLE_ID]);
    await userEvent.click(remove);
    const dialog = await screen.findByRole("alertdialog", { name: "删除作品" });
    expect(dialog).toHaveTextContent(`删除「${older.name}」？`);
    expect(dialog).toHaveTextContent("成片和编排会删除，不可恢复。正在处理的任务会停止。");
    // The task's line stands on its own under the body (M1-2, 用户 12-11).
    expect(within(dialog).getByText("正在处理的任务会停止。").tagName).toBe("SPAN");
    await userEvent.click(within(dialog).getByRole("button", { name: "删除" }));
    expect(await screen.findByText("已删除")).toBeInTheDocument();
    await waitFor(() => expect(document.getElementById(`state-${older.id}`)).toBeNull());
    expect(fake.list().items.map((item) => item.id)).toEqual([newer.id, SAMPLE_ID]);
  });

  // #952 b: a project failed because DeepSeek refused VNAS's key says so, not 服务中断.
  it("says a failure's cause where it has one", async () => {
    const work = fake.create("k", [{ name: "a.mp4", size: 1, modifiedAt: "2026-11-20T08:00:00Z", read: true }]).project;
    fake.generate(work.id, "g");
    fake.fail(work.id, "generate", "service_down", "vnas_key_refused");
    render(<VideoCutPanel poll={30} />);
    const works = await screen.findByRole("region", { name: "作品" });
    const card = await within(works).findByRole("button", { name: work.name });
    expect(card).toHaveAccessibleDescription("失败 · VNAS 密钥无效");
  });

  it("deletes the sample from this member's list after asking, as any project (PRD v0.5)", async () => {
    render(<VideoCutPanel poll={30} />);
    const works = await screen.findByRole("region", { name: "作品" });
    const sample = await within(works).findByRole("button", { name: "示例" });
    await userEvent.click(within(sample.closest("article") as HTMLElement).getByRole("button", { name: "删除" }));
    const dialog = await screen.findByRole("alertdialog", { name: "删除作品" });
    expect(dialog).toHaveTextContent("删除示例作品？");
    expect(dialog).toHaveTextContent("只是不再显示，不影响其他人。");
    await userEvent.click(within(dialog).getByRole("button", { name: "删除" }));
    expect(await screen.findByText("已删除")).toBeInTheDocument();
    await waitFor(() => expect(document.getElementById(`state-${SAMPLE_ID}`)).toBeNull());
    expect(fake.list().items).toEqual([]);
    // Still there to read, for whoever opens it.
    expect(fake.project(SAMPLE_ID).sample).toBe(true);
  });
});
