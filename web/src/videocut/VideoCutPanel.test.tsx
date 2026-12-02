import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { http, server } from "../test/server";
import { getTimeline, type Project } from "./api/client";
import { CutProvider, type CutStore, createCutStore } from "./app/cutStore";
import { useEditor } from "./app/editor";
import { useExportFailure } from "./app/events";
import { useExport } from "./app/features";
import { localImport } from "./app/localImport";
import { venusUpload } from "./app/venusUpload";
import { keys } from "./app/works";
import { VenusFake } from "./mocks/fake";
import { videocutHandlers } from "./mocks/handlers";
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

    // Pending: the prepare page, with its slots.
    expect(await screen.findByRole("region", { name: "M4-5" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "按天概览" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "开始生成" }));

    // Being made: the film page's 生成中, the parts drawn from the song and no shots yet.
    expect(await screen.findByText("生成中")).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "M5-1" })).toBeInTheDocument();
    expect(screen.getByText("生成完成后出现")).toBeInTheDocument();
    expect(
      await within(screen.getByRole("region", { name: "M6-3" })).findByRole("button", { name: "副歌" }),
    ).toBeDisabled();

    // Made: the player, the assistant and the shots; the label goes.
    expect(await screen.findByRole("button", { name: "镜头 1" }, { timeout: 5_000 })).toBeInTheDocument();
    expect(screen.queryByText("生成中")).toBeNull();
    expect(screen.getByRole("region", { name: "M6-1" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "M8" })).toBeInTheDocument();
    expect(await screen.findByText("成片已生成")).toBeInTheDocument();
  });

  it("turns the inspector to the shot clicked, and moves the playhead to it", async () => {
    render(<VideoCutPanel poll={30} />);
    await userEvent.click(await screen.findByRole("button", { name: "示例" }));
    await userEvent.click(await screen.findByRole("button", { name: "镜头 3" }));
    expect(screen.getByRole("button", { name: "镜头 3" })).toHaveAttribute("aria-pressed", "true");
    expect(within(screen.getByRole("region", { name: "分镜" })).getByText("镜头 3")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "M8" })).toBeNull();
    // Slot 3 starts 4 seconds in: two 2-second slots of 前奏 before it.
    expect(screen.getByRole("status", { name: "播放头" })).toHaveTextContent(/^00:04$/);
  });
});

describe("what the shell tells once", () => {
  it("offers the download of a film exported while the page was not open, once", async () => {
    const project = madeFilm("k3");
    fake.export(project.id, "e");
    fake.step(project.id);
    localStorage.clear();
    const first = render(<VideoCutPanel poll={30} />);
    await userEvent.click(await screen.findByRole("button", { name: project.name }));
    expect(await screen.findByText("成片已导出，点此下载")).toBeInTheDocument();
    first.unmount();
    render(<VideoCutPanel poll={30} />);
    await userEvent.click(await screen.findByRole("button", { name: project.name }));
    await screen.findByRole("region", { name: "M6-1" });
    expect(screen.queryByText("成片已导出，点此下载")).toBeNull();
  });

  it("takes a project's banner away when the member leaves it", async () => {
    const { project } = fake.create("k4", [file("f.mp4")]);
    fake.options.advanceOnRead = false;
    fake.generate(project.id, "g");
    fake.interrupt(project.id);
    render(<VideoCutPanel poll={30} />);
    await userEvent.click(await screen.findByRole("button", { name: project.name }));
    expect(await screen.findByText("上传中断，重新选择文件继续")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "返回" }));
    await screen.findByRole("region", { name: "导入" });
    expect(screen.queryByText("上传中断，重新选择文件继续")).toBeNull();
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
    await userEvent.click(await screen.findByRole("button", { name: "开始生成" }));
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
  it("retries a failed export only when no edit is being made, and locks the edits while it starts", async () => {
    const project = madeFilm("k6");
    const failed: Project = {
      ...fake.step(project.id),
      exportFailure: { reason: "network", retries: 0, at: "2026-12-01T10:00:00Z" },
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
