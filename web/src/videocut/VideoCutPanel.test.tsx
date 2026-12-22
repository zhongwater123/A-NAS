import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import "../test/resizeObserver";
import { http, server } from "../test/server";
import { getTimeline, type Project } from "./api/client";
import { CutProvider, type CutStore, createCutStore } from "./app/cutStore";
import { useEditor } from "./app/editor";
import { useExportFailure, useWorkEvents } from "./app/events";
import { useExport } from "./app/features";
import { localImport } from "./app/localImport";
import { venusUpload } from "./app/venusUpload";
import { keys } from "./app/works";
import { VenusFake } from "./mocks/fake";
import { videocutHandlers } from "./mocks/handlers";
import { BannerProvider } from "./ui/Banner";
import { messages } from "./ui/messages";
import { filmText as t } from "./ui/messages/refine";
import { ToastProvider } from "./ui/Toast";
import { VideoCutPanel } from "./VideoCutPanel";

const file = (name: string) => ({ name, size: 1000, modifiedAt: "2026-11-20T08:00:00Z", read: true, duration: 8 });

let fake: VenusFake;
beforeEach(() => {
  fake = new VenusFake();
  server.use(...videocutHandlers(fake, http));
});

afterEach(() => {
  localImport.clear();
  vi.restoreAllMocks();
});

// chosenHere gives this tab a project's files, as choosing them again
// after a reload does: 开始生成 wants them for the upload. The upload
// itself is venusUpload's, tested there.
function chosenHere(project: Project) {
  vi.spyOn(venusUpload, "start").mockImplementation(() => undefined);
  localImport.rechoose(
    project,
    project.files.map((f) => new File([new Uint8Array(f.size)], f.name, { lastModified: Date.parse(f.modifiedAt) })),
  );
}

// madeFilm is a project whose film has been made.
function madeFilm(key: string) {
  const { project } = fake.create(key, [file(`${key}.mp4`)]);
  fake.generate(project.id, "g");
  while (fake.step(project.id).state !== "ready");
  return project;
}

// wrapperFor puts a hook under the film page's providers.
function wrapperFor(client: QueryClient, store: CutStore) {
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <ToastProvider>
        <CutProvider store={store}>{children}</CutProvider>
      </ToastProvider>
    </QueryClientProvider>
  );
}

// countRequests counts the requests that reach VideoCut and match.
function countRequests(match: (request: Request) => boolean) {
  let count = 0;
  server.events.on("request:start", ({ request }) => {
    if (match(request)) count++;
  });
  return () => count;
}

describe("Venus's shell", () => {
  it("goes from the start page to the prepare page, and to the film page as the film is made", async () => {
    const { project } = fake.create("k1", [file("a.mp4"), file("b.mp4")]);
    chosenHere(project);
    render(<VideoCutPanel poll={30} />);
    await userEvent.click(await screen.findByRole("button", { name: project.name }));

    // Pending: the prepare page.
    await userEvent.click(await screen.findByRole("button", { name: messages.startGenerating }));
    expect(await screen.findByText("AI 生成")).toHaveAttribute("aria-current", "step");
    expect(screen.getAllByRole("progressbar")).toHaveLength(1);
    expect(screen.queryByRole("region", { name: messages.shotTrack })).toBeNull();
    const first = await waitFor(
      () => {
        const frame = document.querySelector<HTMLVideoElement>('video[data-front="true"][src]');
        if (!frame) throw new Error("no first frame");
        return frame;
      },
      { timeout: 5000 },
    );
    Object.defineProperty(first, "readyState", { value: 4 });
    fireEvent.loadedData(first);
    expect(await screen.findByRole("button", { name: "镜头 1" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText(t.title)).toHaveAttribute("aria-current", "step");
    expect(screen.getByRole("region", { name: messages.player })).toBeInTheDocument();
    expect(screen.getByRole("complementary", { name: "画面选择与调整" })).toBeInTheDocument();
  });

  it("turns the inspector to the shot clicked, and moves the playhead to it", async () => {
    const work = madeFilm("made");
    render(<VideoCutPanel poll={30} />);
    await userEvent.click(await screen.findByRole("button", { name: work.name }));
    await userEvent.click(await screen.findByRole("button", { name: "镜头 3" }));
    expect(screen.getByRole("button", { name: "镜头 3" })).toHaveAttribute("aria-pressed", "true");
    expect(
      within(screen.getByRole("complementary", { name: "画面选择与调整" })).getByText("镜头 03"),
    ).toBeInTheDocument();
    // Slot 3 starts 4 seconds in: two 2-second slots of 前奏 before it.
    expect(screen.getByRole("status", { name: "播放头" })).toHaveTextContent(/^00:04\.00$/);
  });
});

describe("what the shell tells once", () => {
  // download counts the film's downloads started (jsdom cannot follow the link).
  function countDownloads() {
    return vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
  }

  it("downloads a film it requested, once, with a toast that offers the download again", async () => {
    const downloads = countDownloads();
    const project = madeFilm("k3");
    localStorage.clear();
    render(<VideoCutPanel poll={30} />);
    await userEvent.click(await screen.findByRole("button", { name: project.name }));
    await screen.findByRole("region", { name: messages.player });
    fake.options.advanceOnRead = false;
    await userEvent.click(screen.getByRole("button", { name: messages.export }));
    fireEvent.load(document.querySelector("figure img") as HTMLImageElement);
    await userEvent.click(screen.getByRole("button", { name: t.startExport }));
    expect(await screen.findByRole("progressbar", { name: messages.exportProgress })).toBeInTheDocument();
    // Half the shots, then the rest (exportProgress).
    act(() => {
      fake.step(project.id);
      fake.step(project.id);
    });
    // The stand-in's film is 48,000,000 bytes: 48 MB as the PRD writes it, not 45.8 MiB.
    expect(await screen.findByText(messages.exported("48 MB"))).toBeInTheDocument();
    expect(downloads).toHaveBeenCalledTimes(1);
    // A plain click: the toast's swipe handling asks for pointer capture.
    fireEvent.click(screen.getByRole("button", { name: messages.downloadHere }));
    expect(downloads).toHaveBeenCalledTimes(2);
    // Read again, the export is not told again.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(downloads).toHaveBeenCalledTimes(2);
  });

  it("says no size when the film comes without one, rather than 0 B", async () => {
    const downloads = countDownloads();
    const project = madeFilm("k12");
    localStorage.clear();
    const exporting: Project = { ...fake.step(project.id), state: "exporting" };
    const exported: Project = {
      ...exporting,
      state: "exported",
      film: { duration: 6, exportedAt: "2026-12-03T10:00:00Z" },
    };
    const shell = ({ children }: { children: ReactNode }) => (
      <ToastProvider>
        <BannerProvider>{children}</BannerProvider>
      </ToastProvider>
    );
    const { rerender } = renderHook((work: Project) => useWorkEvents(work), {
      wrapper: shell,
      initialProps: exporting,
    });
    rerender(exported);
    expect(await screen.findByText(messages.exported())).toBeInTheDocument();
    expect(screen.getByText(messages.exported())).toHaveTextContent(/1080p$/);
    expect(downloads).toHaveBeenCalledTimes(1);
  });

  it("starts nothing for a film exported while the page was not open: 下载 in the top bar has it", async () => {
    const downloads = countDownloads();
    const project = madeFilm("k8");
    fake.export(project.id, "e");
    fake.step(project.id);
    localStorage.clear();
    render(<VideoCutPanel poll={30} />);
    await userEvent.click(await screen.findByRole("button", { name: project.name }));
    await screen.findByRole("region", { name: messages.player });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(downloads).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: messages.downloadHere })).toBeNull();
  });

  it("downloads the film there is when 导出 is clicked again unchanged, rendering nothing", async () => {
    const downloads = countDownloads();
    const project = madeFilm("k13");
    fake.options.advanceOnRead = false;
    fake.export(project.id, "e");
    fake.step(project.id);
    const exportedAt = fake.step(project.id).film?.exportedAt;
    localStorage.clear();
    render(<VideoCutPanel poll={30} />);
    await userEvent.click(await screen.findByRole("button", { name: project.name }));
    await screen.findByRole("region", { name: messages.player });
    await userEvent.click(await screen.findByRole("button", { name: messages.export }));
    fireEvent.load(document.querySelector("figure img") as HTMLImageElement);
    await userEvent.click(screen.getByRole("button", { name: "开始导出" }));
    expect(await screen.findByText(messages.exported("48 MB"))).toBeInTheDocument();
    expect(downloads).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("progressbar", { name: messages.exportProgress })).toBeNull();
    expect(fake.step(project.id)).toMatchObject({ state: "exported", film: { exportedAt } });
    // Read again, the film is not told or downloaded again.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(downloads).toHaveBeenCalledTimes(1);
  });

  it("downloads once a film made since the page last read the work, when 导出 answers it (#1088 review)", async () => {
    const downloads = countDownloads();
    const project = madeFilm("k14");
    fake.options.advanceOnRead = false;
    fake.export(project.id, "e1");
    fake.step(project.id);
    fake.step(project.id);
    localStorage.clear();
    // The page reads the work once, and not again before 导出.
    render(<VideoCutPanel poll={60_000} />);
    await userEvent.click(await screen.findByRole("button", { name: project.name }));
    await screen.findByRole("region", { name: messages.player });
    // Meanwhile, on another device: changed and exported again.
    fake.elapse(60);
    fake.edit(project.id, fake.timeline(project.id).revision, { kind: "move_shot", slot: 1, to: 2 });
    fake.export(project.id, "e2");
    fake.step(project.id);
    const exportedAt = fake.step(project.id).film?.exportedAt;
    await userEvent.click(screen.getByRole("button", { name: messages.export }));
    fireEvent.load(document.querySelector("figure img") as HTMLImageElement);
    await userEvent.click(screen.getByRole("button", { name: "开始导出" }));
    expect(await screen.findByText(messages.exported("48 MB"))).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(downloads).toHaveBeenCalledTimes(1);
    expect(screen.getAllByText(messages.exported("48 MB"))).toHaveLength(1);
    expect(fake.project(project.id)).toMatchObject({ state: "exported", film: { exportedAt } });
  });

  it("puts no banner up while the project is queued: M5-1's estimate line says it", async () => {
    fake.options.advanceOnRead = false;
    const first = fake.create("k10", [file("q1.mp4")]).project;
    fake.generate(first.id, "g1");
    fake.step(first.id);
    const queued = fake.create("k11", [file("q2.mp4")]).project;
    fake.generate(queued.id, "g2");
    expect(fake.step(queued.id).state).toBe("queued");
    const shell = ({ children }: { children: ReactNode }) => (
      <ToastProvider>
        <BannerProvider>{children}</BannerProvider>
      </ToastProvider>
    );
    const { rerender } = renderHook((work: Project) => useWorkEvents(work), {
      wrapper: shell,
      initialProps: fake.project(queued.id),
    });
    rerender({ ...fake.project(queued.id) });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(screen.queryByText(messages.queued)).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("says an interrupted upload on the page, not in a banner (PRD A.2)", async () => {
    const { project } = fake.create("k7", [file("f.mp4")]);
    fake.options.advanceOnRead = false;
    fake.generate(project.id, "g");
    fake.interrupt(project.id);
    render(<VideoCutPanel poll={30} />);
    await userEvent.click(await screen.findByRole("button", { name: project.name }));
    expect(await screen.findByText("文件在本机，重新选择文件继续")).toBeInTheDocument();
    expect(document.querySelector("[class*=banners]")).toBeNull();
  });

  it("says a project is gone only when the server says not found", async () => {
    const project = madeFilm("k5");
    server.use(
      http.get("/api/v1/videocut/projects/{projectId}", ({ response }) =>
        response(503).json({ error: { code: "videocut_unavailable", message: "x" } }),
      ),
    );
    render(<VideoCutPanel poll={30} />);
    await userEvent.click(await screen.findByRole("button", { name: project.name }));
    expect(await screen.findByText("没能读取作品", {}, { timeout: 5_000 })).toBeInTheDocument();
    expect(screen.queryByText("作品已不存在")).toBeNull();
    server.use(
      http.get("/api/v1/videocut/projects/{projectId}", ({ response }) =>
        response(404).json({ error: { code: "not_found", message: "x" } }),
      ),
    );
    await userEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByText("作品已不存在")).toBeInTheDocument();

    // Gone: it is not read again, though the page polls every 30 ms.
    const reads = countRequests(
      (request) => request.method === "GET" && request.url.endsWith(`/projects/${encodeURIComponent(project.id)}`),
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(reads()).toBe(0);
  });
});

describe("starting a film", () => {
  it("says why generating was refused", async () => {
    const { project } = fake.create("k9", [file("h.mp4")]);
    chosenHere(project);
    server.use(
      http.post("/api/v1/videocut/projects/{projectId}/generate", ({ response }) =>
        response(503).json({ error: { code: "videocut_unavailable", message: "x" } }),
      ),
    );
    render(<VideoCutPanel poll={30} />);
    await userEvent.click(await screen.findByRole("button", { name: project.name }));
    await userEvent.click(await screen.findByRole("button", { name: messages.startGenerating }));
    expect(await screen.findByText("剪辑中心暂不可用，请稍后重试")).toBeInTheDocument();
  });
});

describe("useEditor", () => {
  async function readyWork() {
    const project = madeFilm("k2");
    const client = new QueryClient();
    client.setQueryData(keys.timeline(project.id), await getTimeline(project.id));
    return { id: project.id, client };
  }

  function editorFor(id: string, client: QueryClient, mode: "ready" | "exporting") {
    const wrapper = wrapperFor(client, createCutStore({ mode }));
    return renderHook(() => useEditor(id), { wrapper }).result;
  }

  const countEdits = () => countRequests((request) => request.method === "POST" && request.url.includes("/timeline/"));

  it("refuses a second edit while one is being made", async () => {
    const { id, client } = await readyWork();
    const editor = editorFor(id, client, "ready");
    const edits = countEdits();
    let made: boolean[] = [];
    await act(async () => {
      made = await Promise.all([editor.current.remove(1), editor.current.remove(2)]);
    });
    expect(made).toEqual([true, false]);
    expect(edits()).toBe(1);
    await waitFor(() => expect(editor.current.canUndo).toBe(true));
  });

  it("says what was done in PRD A.3's words, and nothing for an in point", async () => {
    const { id, client } = await readyWork();
    const editor = editorFor(id, client, "ready");
    await act(async () => {
      await editor.current.remove(1);
    });
    expect(await screen.findByText("已删除，补入下一候选")).toBeInTheDocument();
    await act(async () => {
      await editor.current.setInPoint(2, 0.5);
    });
    await act(async () => {
      await editor.current.reorderParts(1, 2);
    });
    expect(await screen.findByText("已调整段落顺序，镜头按新段落的卡位重排")).toBeInTheDocument();
    expect(screen.queryByText(/入点/)).toBeNull();
    expect(messages.done.place(4)).toBe("新素材已放进镜头 4");
  });

  it("refuses every edit while the film exports", async () => {
    const { id, client } = await readyWork();
    const editor = editorFor(id, client, "exporting");
    const edits = countEdits();
    let made: boolean[] = [];
    await act(async () => {
      made = [
        await editor.current.replace(1, "x/1"),
        await editor.current.undo(),
        await editor.current.reorderParts(1, 2),
      ];
    });
    expect(made).toEqual([false, false, false]);
    expect(edits()).toBe(0);
  });
});

describe("useExportFailure", () => {
  it("offers 重试 on every failure, the fourth too, and says to contact us from the third", async () => {
    const project = madeFilm("k7");
    const failedAt = (retries: number, at: string): Project => ({
      ...fake.step(project.id),
      exportFailure: { reason: "busy", retries, at },
    });
    localStorage.clear();
    const wrapper = wrapperFor(new QueryClient(), createCutStore({ mode: "ready" }));
    // 导出失败 · 原因, as PRD A.3 writes it.
    const told = `${messages.exportFailed} · ${messages.exportFailureReason.busy}`;
    expect(told).toBe("导出失败 · 服务繁忙");
    const { rerender } = renderHook((work: Project) => useExportFailure(work), {
      wrapper,
      initialProps: failedAt(0, "2026-12-01T10:00:00Z"),
    });
    // The first failure: 重试, no more.
    expect(await screen.findByText(told)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: messages.retry })).toBeInTheDocument();

    // The third: 重试, and to contact us.
    rerender(failedAt(2, "2026-12-01T10:05:00Z"));
    expect(await screen.findByText(`${told} · ${messages.tooManyRetries}`)).toBeInTheDocument();

    // The fourth: still 重试.
    rerender(failedAt(3, "2026-12-01T10:10:00Z"));
    await waitFor(() => expect(screen.getAllByText(`${told} · ${messages.tooManyRetries}`)).toHaveLength(2));
    expect(screen.getAllByRole("button", { name: messages.retry })).toHaveLength(3);
  });

  it("retries a failed export only when no edit is being made, and locks the edits while it starts", async () => {
    const project = madeFilm("k6");
    const failed: Project = {
      ...fake.step(project.id),
      exportFailure: { reason: "render_failed", retries: 0, at: "2026-12-01T10:00:00Z" },
    };
    localStorage.clear();
    const store = createCutStore({ mode: "ready", busy: true });
    const client = new QueryClient();
    const wrapper = wrapperFor(client, store);
    // Whether the edits were locked as each export was asked for.
    const busyAtExport: boolean[] = [];
    countRequests((request) => {
      const isExport = request.method === "POST" && request.url.endsWith("/export");
      if (isExport) busyAtExport.push(store.get().busy);
      return isExport;
    });
    renderHook(() => useExportFailure(failed), { wrapper });

    // An edit is being made: 重试 is refused. A plain click: the toast's
    // swipe handling asks for pointer capture, which jsdom does not have.
    fireEvent.click(await screen.findByRole("button", { name: "重试" }));
    expect(await screen.findByText("上一步还在处理")).toBeInTheDocument();
    expect(busyAtExport).toEqual([]);

    // The edit is done: the export starts, with the edits locked.
    store.set({ busy: false });
    const { result } = renderHook(() => useExport(project.id), { wrapper });
    await act(async () => {
      expect(await result.current.start()).toBe(true);
    });
    expect(busyAtExport).toEqual([true]);
    expect(client.getQueryData<Project>(keys.work(project.id))?.state).toBe("exporting");
  });
});
