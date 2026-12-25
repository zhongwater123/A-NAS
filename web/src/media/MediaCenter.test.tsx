import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import type { MediaLibraryInput, MediaPlayback } from "../api.generated";
import { session } from "../test/fixtures";
import { entry, filesHandlers, folder, sharedSpace, space } from "../test/handlers/files";
import { type MediaOptions, mediaHandlers, mediaHome, mediaLibrary, playback } from "../test/handlers/media";
import { transfersHandlers } from "../test/handlers/transfers";
import { apiError, http, server } from "../test/server";
import { transferStore } from "../transfers/store";
import type { Episode, MediaLibrary, ShowDetail, Title, TitleResults, VideoDetail } from "./api";
import { LibraryDialog } from "./Libraries";
import { MediaCenter } from "./MediaCenter";
import { Player, subtitleFor } from "./Player";

const art = { poster: true, backdrop: true, thumb: true, version: "1" };
const film: Title = {
  id: "video:heat",
  type: "movie",
  libraryId: "library:films",
  title: "盗火线",
  year: 1995,
  addedAt: "2026-10-09T00:00:00Z",
  duration: 10200,
  resolution: "1080p",
  artwork: art,
  favorite: false,
};
const show: Title = {
  id: "show:blossoms",
  type: "show",
  libraryId: "library:films",
  title: "繁花",
  year: 2023,
  addedAt: "2026-10-08T00:00:00Z",
  artwork: art,
  favorite: false,
  seasons: 1,
  episodes: 30,
  watchedEpisodes: 3,
};
const resuming: Title = {
  ...film,
  id: "video:dune",
  title: "沙丘",
  progress: { position: 600, duration: 9300, watched: false, playedAt: "2026-10-10T08:00:00Z" },
};
const library = mediaLibrary({
  counts: { movies: 2, shows: 1, episodes: 30, others: 0, sizeBytes: 9e10 },
  covers: [film.id],
});
const home = mediaHome({
  featured: [resuming, film],
  continue: [resuming],
  recent: [film, show],
  movies: [film, resuming],
  shows: [show],
  libraries: 1,
});
const titles: TitleResults = { items: [film, resuming], total: 2, genres: ["剧情", "犯罪"] };

function detail(title: Title, overrides: Partial<VideoDetail> = {}): VideoDetail {
  return {
    ...title,
    plot: "洛杉矶的警探与大盗。",
    file: { name: "Heat (1995).mkv", folder: "影视/电影", sizeBytes: 8e9, modifiedAt: "2026-10-01T00:00:00Z" },
    media: { container: "MKV", videoCodec: "H.264", audioCodec: "AC3", width: 1920, height: 1080 },
    probeState: "ready",
    audio: [{ index: 0, label: "英语 · AC3 · 5.1", codec: "AC3", default: true }],
    subtitles: [],
    collections: [],
    ...overrides,
  };
}

// serve answers the media center's reads: the libraries, the home rows
// (empty without a library) and every title list with two films; options add
// what a test opens or plays.
function serve(libraries: MediaOptions["libraries"], options: Omit<MediaOptions, "libraries"> = {}) {
  server.use(
    ...mediaHandlers({
      libraries,
      home: typeof libraries === "function" || libraries.length ? home : mediaHome(),
      titles,
      ...options,
    }),
  );
}

// listed answers every title list with the two films and keeps each list's query.
function listed() {
  const queries: URLSearchParams[] = [];
  return {
    queries,
    titles: (query: URLSearchParams) => {
      queries.push(query);
      return titles;
    },
  };
}

// createsLibraries answers a new library with created and keeps what each
// request asked for, with the CSRF token it carried.
function createsLibraries(created: MediaLibrary) {
  const sent: Array<{ input: MediaLibraryInput; csrf: string | null }> = [];
  const handler = http.post("/api/v1/media/libraries", async ({ request, response }) => {
    sent.push({ input: await request.json(), csrf: request.headers.get("X-CSRF-Token") });
    return response(201).json(created);
  });
  return { sent, handler };
}

// renamesFilm keeps each rename of a video's file and answers with 盗火线
// under its new name, after finding the name taken on the first conflicts tries.
function renamesFilm(conflicts = 0) {
  const sent: Array<{ videoId: string; fileName: string }> = [];
  const handler = http.patch("/api/v1/media/videos/{videoId}", async ({ params, request, response }) => {
    const { fileName } = await request.json();
    sent.push({ videoId: params.videoId, fileName });
    if (sent.length <= conflicts)
      return response(409).json(apiError("name_conflict", "a file with this name already exists"));
    return response(200).json(
      detail(film, {
        file: { name: fileName, folder: "影视/电影", sizeBytes: 8e9, modifiedAt: "2026-10-01T00:00:00Z" },
      }),
    );
  });
  return { sent, handler };
}

// Uploads go through the transfer center's tus client; tests answer it.
const tus = vi.hoisted(() => {
  class FakeUpload {
    url: string | null = null;
    constructor(
      readonly file: File,
      readonly options: Record<string, any>,
    ) {
      uploads.push(this);
    }
    start() {}
    abort() {
      return Promise.resolve();
    }
    get metadata() {
      return this.options.metadata as Record<string, string>;
    }
    fail(status: number, code: string) {
      this.options.onError(
        Object.assign(new Error(code), {
          originalRequest: { getMethod: () => "POST" },
          originalResponse: {
            getStatus: () => status,
            getBody: () => JSON.stringify({ error: { code, message: code } }),
          },
        }),
      );
    }
  }
  const uploads: FakeUpload[] = [];
  return { FakeUpload, uploads };
});
vi.mock("tus-js-client", () => ({ Upload: tus.FakeUpload }));

function withPath(file: File, path: string): File {
  Object.defineProperty(file, "webkitRelativePath", { value: path });
  return file;
}

async function dropOnMediaPage(dataTransfer: unknown) {
  const area = screen.getByRole("main");
  expect(fireEvent.dragOver(area, { dataTransfer })).toBe(false);
  fireEvent.dragEnter(area, { dataTransfer });
  expect(fireEvent.drop(await screen.findByText(/松开即可上传/), { dataTransfer })).toBe(false);
}

const droppedVideo = (name: string) => ({ types: ["Files"], items: [], files: [new File(["synthetic"], name)] });

function entryDrop(result: "file failure" | "directory failure" | "delayed success") {
  let goodReads = 0;
  let failedReads = 0;
  let directoryPages = 0;
  let finishDirectory: (() => void) | undefined;
  // Legacy browser callback implementations don't always give a DOMException instance.
  const unavailable = { name: "NotReadableError" };
  const good = new File(["synthetic video"], "同批可读.mp4");
  const goodEntry = {
    name: good.name,
    isFile: true,
    isDirectory: false,
    file: (done: (file: File) => void) => {
      goodReads++;
      done(good);
    },
  };
  const brokenEntry = {
    name: "无法读取.mp4",
    isFile: true,
    isDirectory: false,
    file: (_done: unknown, fail: (error: unknown) => void) => {
      failedReads++;
      fail(new DOMException("synthetic", "NotReadableError"));
    },
  };
  const folder = {
    name: "合成片集",
    isFile: false,
    isDirectory: true,
    createReader: () => ({
      readEntries: (done: (entries: unknown[]) => void, fail: (error: unknown) => void) => {
        directoryPages++;
        if (directoryPages === 1) done(result === "file failure" ? [goodEntry, brokenEntry] : [goodEntry]);
        else if (result === "file failure") done([]);
        else {
          finishDirectory = () => {
            if (result === "delayed success") {
              done([]);
              return;
            }
            failedReads++;
            fail(unavailable);
          };
        }
      },
    }),
  };
  return {
    data: { types: ["Files"], items: [{ kind: "file", webkitGetAsEntry: () => folder }], files: [] },
    counts: () => [directoryPages, goodReads, failedReads],
    finishRemainingPage: async () => {
      await waitFor(() => expect(finishDirectory).toBeTypeOf("function"));
      await act(async () => finishDirectory?.());
    },
  };
}

const uploadWindow = () => screen.findByRole("dialog", { name: "上传视频" });
const localDropProblem = /无法读取拖入的文件/;

describe("local media drop failures", () => {
  it("reports a late directory page failure on the homepage without staging the partial folder", async () => {
    serve([library]);
    const user = userEvent.setup();
    render(<MediaCenter userId="user:admin" isAdmin />);
    await screen.findByRole("region", { name: "精选" });
    const bad = entryDrop("directory failure");
    await dropOnMediaPage(bad.data);
    await bad.finishRemainingPage();
    expect(bad.counts()).toEqual([2, 0, 1]);
    expect(await screen.findByText(localDropProblem)).toBeVisible();
    expect(screen.queryByRole("dialog", { name: "上传视频" })).toBeNull();
    expect(transferStore.getSnapshot().uploads).toHaveLength(0);

    await user.click(screen.getByRole("button", { name: "打开上传" }));
    const view = within(await uploadWindow());
    expect(view.queryByText("同批可读.mp4")).toBeNull();
    expect(view.getByRole("button", { name: "选择文件" })).toBeVisible();
    fireEvent.change(view.getByLabelText("选择要上传的文件"), {
      target: { files: [new File(["manual"], "重新选择.mp4")] },
    });
    expect(await view.findByText("重新选择.mp4")).toBeVisible();
    expect(screen.queryByText(localDropProblem)).toBeNull();
    expect(tus.uploads).toHaveLength(0);
    await user.click(view.getByRole("button", { name: "上传 1 个文件" }));
    expect(tus.uploads.map((upload) => upload.metadata.filename)).toEqual(["重新选择.mp4"]);
  });

  it("reports an unreadable file in its dialog, preserving the staged file and chosen target", async () => {
    const other: MediaLibrary = {
      ...library,
      id: "library:other",
      name: "家庭备选",
      folders: [{ entryId: "file:other", name: "备选", path: "备选" }],
    };
    serve([library, other]);
    const user = userEvent.setup();
    render(<MediaCenter userId="user:admin" isAdmin />);
    await screen.findByRole("region", { name: "精选" });
    await dropOnMediaPage(droppedVideo("先前已暂存.mp4"));
    const dialog = await uploadWindow();
    const view = within(dialog);
    expect(await view.findByText("先前已暂存.mp4")).toBeVisible();
    await user.click(view.getByRole("radio", { name: /家庭备选/ }));
    const bad = entryDrop("file failure");
    expect(fireEvent.drop(dialog, { dataTransfer: bad.data })).toBe(false);

    expect(await view.findByRole("alert")).toHaveTextContent(localDropProblem);
    expect(bad.counts()).toEqual([2, 1, 1]);
    expect(view.getByText("先前已暂存.mp4")).toBeVisible();
    expect(view.queryByText("同批可读.mp4")).toBeNull();
    expect(view.getByRole("navigation", { name: "保存位置" })).toHaveTextContent("家庭备选");
    expect(tus.uploads).toHaveLength(0);
    fireEvent.change(view.getByLabelText("选择要上传的文件"), {
      target: { files: [new File(["manual"], "重新选择.mp4")] },
    });
    expect(await view.findByText("重新选择.mp4")).toBeVisible();
    expect(view.queryByRole("alert")).toBeNull();
    expect(view.getByText("先前已暂存.mp4")).toBeVisible();
    expect(tus.uploads).toHaveLength(0);
    await user.click(view.getByRole("button", { name: "上传 2 个文件" }));
    expect(tus.uploads.map((upload) => [upload.metadata.filename, upload.metadata.parentId])).toEqual([
      ["先前已暂存.mp4", "file:other"],
      ["重新选择.mp4", "file:other"],
    ]);
  });

  it.each(["directory failure", "delayed success"] as const)(
    "does not apply a late page drop to a later explicitly opened window (%s)",
    async (result) => {
      serve([library]);
      const user = userEvent.setup();
      render(<MediaCenter userId="user:admin" isAdmin />);
      await screen.findByRole("region", { name: "精选" });
      const dropped = entryDrop(result);
      await dropOnMediaPage(dropped.data);
      await waitFor(() => expect(dropped.counts()[0]).toBe(2));

      const nav = screen.getByRole("navigation", { name: "影视中心导航" });
      await user.click(within(nav).getByRole("button", { name: /电影/ }));
      await user.click(await screen.findByRole("button", { name: "上传" }));
      const dialog = await uploadWindow();
      const view = within(dialog);
      fireEvent.change(view.getByLabelText("选择要上传的文件"), {
        target: { files: [new File(["manual"], "新窗口手选.mp4")] },
      });
      expect(await view.findByText("新窗口手选.mp4")).toBeVisible();
      await dropped.finishRemainingPage();

      expect(dropped.counts()).toEqual(result === "directory failure" ? [2, 0, 1] : [2, 1, 0]);
      expect(view.getByText("新窗口手选.mp4")).toBeVisible();
      expect(view.queryByText("同批可读.mp4")).toBeNull();
      expect(view.getByRole("button", { name: "上传 1 个文件" })).toBeVisible();
      expect(screen.queryByText(localDropProblem)).toBeNull();
      expect(view.getByRole("navigation", { name: "保存位置" })).toHaveTextContent("家庭影院");
      expect(tus.uploads).toHaveLength(0);
    },
  );

  it("does not apply an old upload window's delayed read to the next visit", async () => {
    serve([library]);
    const user = userEvent.setup();
    render(<MediaCenter userId="user:admin" isAdmin />);
    const nav = await screen.findByRole("navigation", { name: "影视中心导航" });
    await user.click(within(nav).getByRole("button", { name: /电影/ }));
    const open = await screen.findByRole("button", { name: "上传" });
    await user.click(open);
    const old = await uploadWindow();
    const dropped = entryDrop("delayed success");
    expect(fireEvent.drop(old, { dataTransfer: dropped.data })).toBe(false);
    await waitFor(() => expect(dropped.counts()[0]).toBe(2));
    fireEvent.keyDown(old, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "上传视频" })).toBeNull();
    await user.click(open);
    const view = within(await uploadWindow());
    fireEvent.change(view.getByLabelText("选择要上传的文件"), {
      target: { files: [new File(["manual"], "重新打开手选.mp4")] },
    });
    expect(await view.findByText("重新打开手选.mp4")).toBeVisible();
    await dropped.finishRemainingPage();

    expect(dropped.counts()).toEqual([2, 1, 0]);
    expect(view.queryByText("同批可读.mp4")).toBeNull();
    expect(view.getByRole("button", { name: "上传 1 个文件" })).toBeVisible();
    expect(tus.uploads).toHaveLength(0);
  });

  it.each(["delayed success", "directory failure"] as const)(
    "keeps consecutive page drops in the same upload visit (%s first)",
    async (result) => {
      serve([library]);
      render(<MediaCenter userId="user:admin" isAdmin />);
      await screen.findByRole("region", { name: "精选" });
      const first = entryDrop(result);
      await dropOnMediaPage(first.data);
      await waitFor(() => expect(first.counts()[0]).toBe(2));
      const second = droppedVideo("第二批保留.mp4");
      // The base opens its dialog before the first browser read finishes.
      const active = screen.queryByRole("dialog", { name: "上传视频" });
      if (active) expect(fireEvent.drop(active, { dataTransfer: second })).toBe(false);
      else await dropOnMediaPage(second);
      const view = within(await uploadWindow());
      expect(await view.findByText("第二批保留.mp4")).toBeVisible();
      await first.finishRemainingPage();

      if (result === "delayed success") {
        expect(first.counts()).toEqual([2, 1, 0]);
        expect(await view.findByText("同批可读.mp4")).toBeVisible();
        expect(view.getByRole("button", { name: "上传 2 个文件" })).toBeVisible();
        expect(screen.queryByText(localDropProblem)).toBeNull();
      } else {
        expect(first.counts()).toEqual([2, 0, 1]);
        expect(await screen.findByText(localDropProblem)).toBeVisible();
        expect(view.queryByText("同批可读.mp4")).toBeNull();
        expect(view.getByRole("button", { name: "上传 1 个文件" })).toBeVisible();
      }
      expect(tus.uploads).toHaveLength(0);
    },
  );

  it.each(["before", "after"] as const)(
    "keeps the read warning if the first drop fails %s another batch is staged",
    async (order) => {
      serve([library]);
      render(<MediaCenter userId="user:admin" isAdmin />);
      await screen.findByRole("region", { name: "精选" });
      await dropOnMediaPage(droppedVideo("先前已暂存.mp4"));
      const dialog = await uploadWindow();
      const view = within(dialog);
      const bad = entryDrop("directory failure");
      expect(fireEvent.drop(dialog, { dataTransfer: bad.data })).toBe(false);
      await waitFor(() => expect(bad.counts()[0]).toBe(2));
      if (order === "before") {
        await bad.finishRemainingPage();
        expect(await view.findByRole("alert")).toHaveTextContent(localDropProblem);
      }

      expect(fireEvent.drop(dialog, { dataTransfer: droppedVideo("同窗口下一批.mp4") })).toBe(false);
      expect(await view.findByText("同窗口下一批.mp4")).toBeVisible();
      if (order === "after") await bad.finishRemainingPage();

      expect(bad.counts()).toEqual([2, 0, 1]);
      expect(view.getByRole("alert")).toHaveTextContent(localDropProblem);
      expect(view.getByText("先前已暂存.mp4")).toBeVisible();
      expect(view.queryByText("同批可读.mp4")).toBeNull();
      expect(view.getByRole("button", { name: "上传 2 个文件" })).toBeVisible();
      expect(transferStore.getSnapshot().uploads).toHaveLength(0);
      expect(tus.uploads).toHaveLength(0);
    },
  );

  it("clears the read warning on a nonempty explicit folder selection", async () => {
    serve([library]);
    render(<MediaCenter userId="user:admin" isAdmin />);
    await screen.findByRole("region", { name: "精选" });
    await dropOnMediaPage(droppedVideo("先前已暂存.mp4"));
    const dialog = await uploadWindow();
    const view = within(dialog);
    const bad = entryDrop("file failure");
    expect(fireEvent.drop(dialog, { dataTransfer: bad.data })).toBe(false);
    expect(await view.findByRole("alert")).toHaveTextContent(localDropProblem);

    const input = view.getByLabelText("选择要上传的文件夹");
    fireEvent.change(input, { target: { files: [] } });
    expect(view.getByRole("alert")).toHaveTextContent(localDropProblem);

    const picked = withPath(new File(["manual"], "重新选择.mp4"), "重选片集/重新选择.mp4");
    fireEvent.change(input, { target: { files: [picked] } });
    expect(await view.findByText("重新选择.mp4")).toBeVisible();
    expect(view.getByText(/重选片集 ·/)).toBeVisible();
    expect(view.queryByRole("alert")).toBeNull();
    expect(view.getByText("先前已暂存.mp4")).toBeVisible();
    expect(transferStore.getSnapshot().uploads).toHaveLength(0);
    expect(tus.uploads).toHaveLength(0);
  });

  it("does not reuse a failed drop's target for a new category", async () => {
    const movies: MediaLibrary = { ...library, id: "library:movies", kind: "movies", name: "仅电影库" };
    const shows: MediaLibrary = { ...library, id: "library:shows", kind: "shows", name: "仅剧集库" };
    serve([movies, shows]);
    const user = userEvent.setup();
    render(<MediaCenter userId="user:admin" isAdmin />);
    await screen.findByRole("region", { name: "精选" });
    const nav = within(screen.getByRole("navigation", { name: "影视中心导航" }));
    await user.click(nav.getByRole("button", { name: /电影/ }));
    await dropOnMediaPage(entryDrop("file failure").data);
    expect(await screen.findByText(localDropProblem)).toBeVisible();
    await user.click(nav.getByRole("button", { name: /电视剧/ }));
    await dropOnMediaPage(droppedVideo("新剧集.mp4"));
    const view = within(await uploadWindow());

    expect(await view.findByText("新剧集.mp4")).toBeVisible();
    expect(view.getByRole("navigation", { name: "保存位置" })).toHaveTextContent("仅剧集库");
    expect(tus.uploads).toHaveLength(0);
  });

  it("reports an unreadable drop even without any uploaded library", async () => {
    serve([]);
    const user = userEvent.setup();
    render(<MediaCenter userId="user:admin" isAdmin />);
    await screen.findByRole("button", { name: "新建媒体库" });
    const bad = entryDrop("file failure");
    await dropOnMediaPage(bad.data);
    expect(await screen.findByText(localDropProblem)).toBeVisible();
    expect(bad.counts()).toEqual([2, 1, 1]);
    expect(screen.queryByRole("dialog", { name: "上传视频" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "打开上传" }));
    expect(within(await uploadWindow()).getByText("还没有媒体库")).toBeVisible();
    expect(tus.uploads).toHaveLength(0);
  });

  it.each([false, true])("does not reset earlier staging for a failed page drop (success: %s)", async (success) => {
    serve([library]);
    const user = userEvent.setup();
    render(<MediaCenter userId="user:admin" isAdmin />);
    await screen.findByRole("region", { name: "精选" });
    await dropOnMediaPage(droppedVideo("先传.mp4"));
    const view = within(await uploadWindow());
    await user.click(await view.findByRole("button", { name: "上传 1 个文件" }));
    expect(tus.uploads.map((upload) => upload.metadata.filename)).toEqual(["先传.mp4"]);
    fireEvent.change(view.getByLabelText("选择要上传的文件"), {
      target: { files: [new File(["staged"], "此前暂存.mp4")] },
    });
    expect(await view.findByText("此前暂存.mp4")).toBeVisible();
    await user.click(view.getByRole("button", { name: "在后台上传" }));
    await act(async () => tus.uploads[0].options.onSuccess());
    expect(await screen.findByText("已上传 1 个文件，新视频稍后出现在影视中心")).toBeVisible();

    if (success) {
      await dropOnMediaPage(droppedVideo("这批新选.mp4"));
      const next = within(await uploadWindow());
      expect(await next.findByText("这批新选.mp4")).toBeVisible();
      // A successful new visit still resets previous inactive items as before.
      expect(next.queryByText("此前暂存.mp4")).toBeNull();
    } else {
      const bad = entryDrop("file failure");
      await dropOnMediaPage(bad.data);
      expect(await screen.findByText(localDropProblem)).toBeVisible();
      await user.click(screen.getByRole("button", { name: "打开上传" }));
      const next = within(await uploadWindow());
      expect(next.getByText("此前暂存.mp4")).toBeVisible();
      expect(next.queryByText("同批可读.mp4")).toBeNull();
      expect(next.getByRole("button", { name: "上传 1 个文件" })).toBeVisible();
    }
    expect(tus.uploads).toHaveLength(1);
  });
});

beforeEach(() => {
  setSession(session({ id: "user:admin" }, { csrfToken: "csrf", expiresAt: "2099-01-01T00:00:00Z" }));
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => Promise.resolve());
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
  window.localStorage.clear();
  tus.uploads.length = 0;
  // The transfer center lists the NAS's transfers as it attaches, and again after uploads.
  server.use(...transfersHandlers().handlers);
  transferStore.attach("user:admin");
});

afterEach(() => {
  transferStore.reset();
  vi.restoreAllMocks();
});

describe("MediaCenter", () => {
  it("cancels an abandoned directory read when going back in the library wizard", async () => {
    let release = () => {};
    const pending = new Promise<void>((resolve) => (release = resolve));
    const reads: AbortSignal[] = [];
    server.use(
      http.get("/api/v1/spaces/{spaceId}/entries", async ({ request, response }) => {
        reads.push(request.signal);
        await pending;
        return response(200).json({ items: [folder("旧目录")] });
      }),
    );
    const user = userEvent.setup();
    render(<LibraryDialog spaces={[sharedSpace]} isAdmin onClose={vi.fn()} onSaved={vi.fn()} />);
    try {
      const dialog = await screen.findByRole("dialog", { name: "新建媒体库" });
      await user.click(within(dialog).getByRole("button", { name: "下一步" }));
      await waitFor(() => expect(reads).toHaveLength(1));
      expect(reads[0].aborted).toBe(false);
      await user.click(within(dialog).getByRole("button", { name: "上一步" }));
      expect(reads[0].aborted).toBe(true);
      expect(within(dialog).queryByText("旧目录")).toBeNull();
    } finally {
      release();
    }
  });

  it("guides a new household to create a library from folders of a space", async () => {
    const created: MediaLibrary = {
      ...library,
      id: "library:new",
      name: "电影",
      kind: "movies",
      scan: { state: "scanning", pending: 0 },
    };
    const creates = createsLibraries(created);
    serve([]);
    server.use(
      ...filesHandlers({
        spaces: [space("space:mine", { kind: "private", name: "owner", ownerUserId: "user:admin" }), sharedSpace],
        entries: [folder("电影", { id: "file:movies" }), entry("notes.txt", { id: "file:notes", sizeBytes: 3 })],
      }),
      creates.handler,
    );
    const user = userEvent.setup();
    render(<MediaCenter userId="user:admin" isAdmin />);
    expect(await screen.findByRole("heading", { name: "还没有媒体库" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "新建媒体库" }));

    const dialog = await screen.findByRole("dialog", { name: "新建媒体库" });
    await user.type(within(dialog).getByRole("textbox"), "电影");
    await user.click(within(dialog).getByRole("radio", { name: /^电影/ }));
    await user.click(within(dialog).getByRole("button", { name: "下一步" }));
    expect(within(dialog).getByRole("tab", { name: "共享空间" }).getAttribute("aria-selected")).toBe("true");
    expect(await within(dialog).findByRole("button", { name: "选择电影" })).toBeTruthy();
    expect(within(dialog).queryByText("notes.txt")).toBeNull();
    await user.click(within(dialog).getByRole("button", { name: "选择电影" }));
    expect(within(dialog).getByLabelText("已选择的文件夹").textContent).toContain("电影");
    await user.click(within(dialog).getByRole("button", { name: "创建并扫描" }));

    await waitFor(() => expect(creates.sent).toHaveLength(1));
    expect(creates.sent[0]).toEqual({
      input: { name: "电影", kind: "movies", folderIds: ["file:movies"], spaceId: "space:shared" },
      csrf: "csrf",
    });
    expect(await screen.findByText("已创建“电影”，正在扫描")).toBeTruthy();
  });

  it("names an unnamed library after its folder and picks folders by pressing them", async () => {
    const creates = createsLibraries({ ...library, id: "library:new", name: "电影" });
    serve([]);
    server.use(
      ...filesHandlers({
        spaces: [sharedSpace],
        entries: [
          folder("影视", { id: "file:media" }),
          folder("电影", { id: "file:movies", parentId: "file:media" }),
          folder("剧集", { id: "file:shows", parentId: "file:media" }),
        ],
      }),
      creates.handler,
    );
    const user = userEvent.setup();
    render(<MediaCenter userId="user:admin" isAdmin />);
    await user.click(await screen.findByRole("button", { name: "新建媒体库" }));
    const dialog = await screen.findByRole("dialog", { name: "新建媒体库" });
    // Nor is a type: the one that tells films, shows and home videos apart is chosen.
    const kinds = within(dialog).getAllByRole("radio");
    expect(kinds[0].textContent).toContain("混合");
    expect(kinds.map((kind) => kind.getAttribute("aria-checked"))).toEqual(["true", "false", "false", "false"]);
    // A name is not needed to go on.
    await user.click(within(dialog).getByRole("button", { name: "下一步" }));

    // Pressing a folder picks it; its arrow goes inside, where the folder itself can be picked too.
    await user.click(await within(dialog).findByRole("button", { name: "选择影视" }));
    expect(within(dialog).getByLabelText("已选择的文件夹").textContent).toBe("影视");
    await user.click(within(dialog).getByRole("button", { name: "打开影视" }));
    expect(await within(dialog).findByRole("button", { name: "选择电影" })).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "取消选择影视" }));
    await user.click(within(dialog).getByRole("button", { name: "选择电影" }));
    expect(within(dialog).getByRole("button", { name: "取消选择电影" }).getAttribute("aria-pressed")).toBe("true");
    await user.click(within(dialog).getByRole("button", { name: "创建并扫描" }));

    await waitFor(() => expect(creates.sent).toHaveLength(1));
    expect(creates.sent[0].input).toEqual({
      name: "电影",
      kind: "mixed",
      folderIds: ["file:movies"],
      spaceId: "space:shared",
    });
  });

  it("keeps the type of a library being edited", async () => {
    render(<LibraryDialog library={library} spaces={[sharedSpace]} isAdmin onClose={vi.fn()} onSaved={vi.fn()} />);
    const dialog = await screen.findByRole("dialog", { name: "编辑媒体库" });
    expect(within(dialog).getByRole("radio", { checked: true }).textContent).toContain("电影");
  });

  it("takes files dropped on the home page into an upload instead of letting the browser open them", async () => {
    serve([library]);
    render(<MediaCenter userId="user:admin" isAdmin />);
    await screen.findByRole("region", { name: "精选" });
    const dataTransfer = { types: ["Files"], items: [], files: [new File(["clip"], "Up (2009).mp4")] };
    const main = screen.getByRole("main");
    expect(fireEvent.dragOver(main, { dataTransfer })).toBe(false);
    fireEvent.dragEnter(main, { dataTransfer });
    const overlay = await screen.findByText("松开即可上传到媒体库");
    expect(fireEvent.drop(overlay, { dataTransfer })).toBe(false);
    const dialog = await screen.findByRole("dialog", { name: "上传视频" });
    expect(await within(dialog).findByText("Up (2009).mp4")).toBeTruthy();
    // The dialog has the keyboard, so Escape closes it.
    expect(document.activeElement).toBe(dialog);
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "上传视频" })).toBeNull();
  });

  it("keeps the shelf link and play button typography above the window defaults", async () => {
    serve([library]);
    render(<MediaCenter userId="user:admin" isAdmin />);
    const recent = await screen.findByRole("region", { name: "最近添加" });
    const more = getComputedStyle(within(recent).getByRole("button", { name: "查看全部" }));
    expect(more.fontSize).toBe("12px");
    expect(more.fontWeight).toBe("600");
    const hero = screen.getByRole("region", { name: "精选" });
    expect(getComputedStyle(within(hero).getByRole("button", { name: /继续播放/ })).fontWeight).toBe("650");
  });

  it("shows the home rows and navigates the sidebar", async () => {
    const lists = listed();
    const favorites: string[] = [];
    serve([library], { titles: lists.titles, videos: [detail(film)] });
    server.use(
      http.put("/api/v1/media/favorites/{titleId}", ({ params, response }) => {
        favorites.push(params.titleId);
        return response(204).empty();
      }),
    );
    const user = userEvent.setup();
    render(<MediaCenter userId="user:admin" isAdmin />);
    const hero = await screen.findByRole("region", { name: "精选" });
    expect(within(hero).getByRole("heading", { name: "沙丘" })).toBeTruthy();
    expect(within(hero).getByRole("button", { name: /继续播放/ })).toBeTruthy();
    const continueRow = screen.getByRole("region", { name: "继续观看" });
    expect(within(continueRow).getByText("沙丘")).toBeTruthy();
    const nav = screen.getByRole("navigation", { name: "影视中心导航" });
    expect(within(nav).getByRole("button", { name: /电视剧/ }).textContent).toContain("1");

    // A card opens its detail page; the heart saves a favorite.
    const recent = screen.getByRole("region", { name: "最近添加" });
    await user.click(within(recent).getByRole("button", { name: "打开盗火线" }));
    expect(await screen.findByRole("heading", { name: "盗火线" })).toBeTruthy();
    expect(screen.getByText("洛杉矶的警探与大盗。")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "收藏" }));
    await waitFor(() => expect(favorites).toEqual(["video:heat"]));

    await user.click(within(nav).getByRole("button", { name: /电影/ }));
    expect(await screen.findByRole("heading", { name: /^电影/ })).toBeTruthy();
    await waitFor(() => expect(lists.queries.some((query) => query.get("category") === "movie")).toBe(true));
    await user.click(screen.getByRole("button", { name: "犯罪" }));
    await waitFor(() => expect(lists.queries.some((query) => query.get("genre") === "犯罪")).toBe(true));

    await user.type(screen.getByRole("textbox", { name: "搜索影视" }), "沙丘");
    expect(await screen.findByRole("heading", { name: /沙丘”的搜索结果/ })).toBeTruthy();
    await waitFor(() => expect(lists.queries.some((query) => query.get("q") === "沙丘")).toBe(true));
  });

  it("gives each of a card's controls its own button", async () => {
    const favorites: string[] = [];
    serve([library], { titles: listed().titles, videos: [detail(film)] });
    server.use(
      http.put("/api/v1/media/favorites/{titleId}", ({ params, response }) => {
        favorites.push(params.titleId);
        return response(204).empty();
      }),
    );
    const user = userEvent.setup();
    render(<MediaCenter userId="user:admin" isAdmin />);
    const recent = await screen.findByRole("region", { name: "最近添加" });
    const card = within(recent).getByRole("article", { name: "盗火线" });
    // A button's contents are not separate controls, so the cover holds none
    // of the others; Tab goes cover, play, 收藏, more.
    const cover = within(card).getByRole("button", { name: "打开盗火线" });
    const controls = [
      within(card).getByRole("button", { name: "播放盗火线" }),
      within(card).getByRole("button", { name: "收藏" }),
      within(card).getByRole("button", { name: "盗火线的更多操作" }),
    ];
    for (const control of controls) expect(cover.contains(control)).toBe(false);
    cover.focus();
    for (const control of controls) {
      await user.tab();
      expect(document.activeElement).toBe(control);
    }

    // Enter on 收藏 is the heart's alone.
    controls[1].focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(favorites).toEqual(["video:heat"]));
    expect(screen.queryByRole("heading", { name: "盗火线" })).toBeNull();

    // On a still card's menu, Enter opens the menu, not the player.
    within(screen.getByRole("region", { name: "继续观看" }))
      .getByRole("button", { name: "沙丘的更多操作" })
      .focus();
    await user.keyboard("{Enter}");
    expect(await screen.findByRole("menu")).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "播放 沙丘" })).toBeNull();
    await user.keyboard("{Escape}");

    // Space on the cover opens the title, as Enter does.
    within(screen.getByRole("region", { name: "最近添加" }))
      .getByRole("button", { name: "打开盗火线" })
      .focus();
    await user.keyboard(" ");
    expect(await screen.findByRole("heading", { name: "盗火线" })).toBeTruthy();
  });

  it("lists history by day and removes entries", async () => {
    const episode: Title = {
      ...film,
      id: "video:blossoms-3",
      type: "episode",
      title: "第 3 集",
      showId: show.id,
      showTitle: "繁花",
      season: 1,
      episode: 3,
      progress: { position: 0, duration: 2700, watched: true, playedAt: "2026-10-10T07:00:00Z" },
    };
    const removed: string[] = [];
    let cleared = 0;
    serve([library], { history: [resuming, episode] });
    server.use(
      http.delete("/api/v1/media/history/{videoId}", ({ params, response }) => {
        removed.push(params.videoId);
        return response(204).empty();
      }),
      http.delete("/api/v1/media/history", ({ response }) => {
        cleared++;
        return response(204).empty();
      }),
    );
    const user = userEvent.setup();
    render(<MediaCenter userId="user:admin" isAdmin />);
    const nav = await screen.findByRole("navigation", { name: "影视中心导航" });
    await user.click(within(nav).getByRole("button", { name: "最近播放" }));
    const card = await screen.findByRole("article", { name: "沙丘" });
    expect(card.textContent).toMatch(/剩余/);
    // An episode's card shows the show, so its caption says which episode.
    expect(screen.getByRole("article", { name: "繁花" }).textContent).toContain("S1 · E3 · 已看完");
    await user.click(within(card).getByRole("button", { name: "沙丘的更多操作" }));
    await user.click(screen.getByRole("menuitem", { name: "从记录中移除" }));
    await waitFor(() => expect(removed).toEqual(["video:dune"]));
    await user.click(screen.getByRole("button", { name: "清空记录" }));
    await user.click(
      within(await screen.findByRole("dialog", { name: "清空播放记录？" })).getByRole("button", { name: "清空" }),
    );
    await waitFor(() => expect(cleared).toBe(1));
    expect(removed).toHaveLength(1);
  });

  it("resumes a converted stream, restarts it to seek and saves progress", async () => {
    const stream = "/api/v1/media/videos/video%3Adune/stream?mode=remux&audio=0&quality=original";
    const progress: Array<{ videoId: string; position: number; duration?: number }> = [];
    serve([library], {
      videos: [detail(resuming, { subtitles: [{ id: "x0", label: "简体中文", language: "zh-Hans", external: true }] })],
      playback: (videoId) =>
        videoId === resuming.id
          ? playback(stream, {
              mode: "remux",
              duration: 9300,
              reason: "浏览器无法播放 AC3 音频，正在转换音频",
              qualities: ["original", "720p", "480p"],
            })
          : undefined,
    });
    server.use(
      http.put("/api/v1/media/videos/{videoId}/progress", async ({ params, request, response }) => {
        const saved = await request.json();
        progress.push({ videoId: params.videoId, ...saved });
        return response(200).json({ position: saved.position, duration: saved.duration ?? 0, watched: false });
      }),
    );
    const user = userEvent.setup();
    render(<MediaCenter userId="user:admin" isAdmin />);
    const hero = await screen.findByRole("region", { name: "精选" });
    await user.click(within(hero).getByRole("button", { name: /继续播放/ }));
    const player = await screen.findByRole("dialog", { name: "播放 沙丘" });
    const video = player.querySelector("video")!;
    await waitFor(() => expect(video.getAttribute("src")).toBe(`${stream}&start=600.000`));
    expect(within(player).getByText("转换封装")).toBeTruthy();
    expect(within(player).getByRole("status").textContent).toContain("已从 10:00 继续播放");
    expect(player.querySelector("track")?.getAttribute("src")).toBe("/api/v1/media/videos/video%3Adune/subtitles/x0");

    fireEvent.playing(video);
    fireEvent.keyDown(player, { key: "ArrowRight" });
    await waitFor(() => expect(video.getAttribute("src")).toBe(`${stream}&start=610.000`));
    fireEvent.pause(video);
    await waitFor(() => expect(progress).toHaveLength(1));
    expect(progress[0]).toEqual({ videoId: "video:dune", position: 610, duration: 9300 });

    await user.click(within(player).getByRole("button", { name: "播放设置" }));
    expect(within(player).getByText("浏览器无法播放 AC3 音频，正在转换音频")).toBeTruthy();
    await act(async () => {
      fireEvent.keyDown(player, { key: "Escape" });
    });
    await act(async () => {
      fireEvent.keyDown(player, { key: "Escape" });
    });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "播放 沙丘" })).toBeNull());
  });

  it("rescans a library and shows that it is scanning", async () => {
    const scanning: MediaLibrary = { ...library, scan: { state: "scanning", pending: 0 } };
    const scans: string[] = [];
    // The server keeps reporting the scan while it runs.
    serve(() => (scans.length ? [scanning] : [library]));
    server.use(
      http.post("/api/v1/media/libraries/{libraryId}/scan", ({ params, response }) => {
        scans.push(params.libraryId);
        return response(202).json(scanning);
      }),
    );
    const user = userEvent.setup();
    render(<MediaCenter userId="user:admin" isAdmin />);
    const nav = await screen.findByRole("navigation", { name: "影视中心导航" });
    await user.click(within(nav).getByRole("button", { name: /媒体库/ }));
    await user.click(await screen.findByRole("button", { name: "家庭影院的操作" }));
    await user.click(screen.getByRole("menuitem", { name: "重新扫描" }));
    expect(await screen.findByText("正在重新扫描“家庭影院”")).toBeTruthy();
    expect(screen.getByText("正在扫描文件夹…")).toBeTruthy();
    expect(screen.queryByText("请求失败，请稍后再试")).toBeNull();
    expect(scans).toEqual(["library:films"]);
  });

  it("creates a collection and adds a title to it from a card", async () => {
    const added: Array<{ collectionId: string; items: string[] }> = [];
    serve([library], {
      collections: [
        { id: "collection:weekend", name: "周末片单", automatic: false, count: 0, updatedAt: "", covers: [] },
      ],
    });
    server.use(
      http.post("/api/v1/media/collections/{collectionId}/items", async ({ params, request, response }) => {
        added.push({ collectionId: params.collectionId, ...(await request.json()) });
        return response(204).empty();
      }),
    );
    const user = userEvent.setup();
    render(<MediaCenter userId="user:admin" isAdmin />);
    const recent = await screen.findByRole("region", { name: "最近添加" });
    await user.click(within(recent).getByRole("button", { name: "盗火线的更多操作" }));
    await user.click(screen.getByRole("menuitem", { name: "加入合集…" }));
    const picker = await screen.findByRole("dialog", { name: "加入合集" });
    await user.click(await within(picker).findByRole("button", { name: /周末片单/ }));
    await waitFor(() => expect(added).toEqual([{ collectionId: "collection:weekend", items: ["video:heat"] }]));
  });

  it("uploads films from the movies page into a library that holds them", async () => {
    const movies: MediaLibrary = {
      ...library,
      id: "library:movies",
      name: "电影收藏",
      kind: "movies",
      folders: [{ entryId: "file:movies", name: "电影", path: "电影" }],
    };
    const shows: MediaLibrary = {
      ...library,
      id: "library:shows",
      name: "追剧",
      kind: "shows",
      folders: [{ entryId: "file:shows", name: "剧集", path: "剧集" }],
    };
    serve([library, movies, shows]);
    const user = userEvent.setup();
    render(<MediaCenter userId="user:admin" isAdmin />);
    const nav = await screen.findByRole("navigation", { name: "影视中心导航" });
    await user.click(within(nav).getByRole("button", { name: /电影/ }));
    await user.click(await screen.findByRole("button", { name: "上传" }));
    const dialog = await screen.findByRole("dialog", { name: "上传视频" });
    // The movies page offers the libraries whose films it lists.
    expect(
      within(dialog)
        .getAllByRole("radio")
        .map((choice) => choice.textContent),
    ).toEqual([expect.stringContaining("家庭影院"), expect.stringContaining("电影收藏")]);
    await user.click(within(dialog).getByRole("radio", { name: /电影收藏/ }));
    fireEvent.change(within(dialog).getByLabelText("选择要上传的文件"), {
      target: {
        files: [
          new File(["video"], "Heat (1995).mkv"),
          new File(["subtitle"], "Heat (1995).zh.srt"),
          new File(["x"], "readme.txt"),
        ],
      },
    });
    expect(within(dialog).getByText("不是视频、字幕、NFO 或海报，已跳过")).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "上传 2 个文件" }));
    // The whole batch is queued at once in the transfer center.
    expect(transferStore.getSnapshot().uploads.map((upload) => [upload.name, upload.target.label])).toEqual([
      ["Heat (1995).mkv", "影视中心 · 电影收藏"],
      ["Heat (1995).zh.srt", "影视中心 · 电影收藏"],
    ]);
    expect(
      tus.uploads.map((upload) => [
        upload.options.endpoint,
        upload.metadata.spaceId,
        upload.metadata.parentId,
        upload.metadata.filename,
      ]),
    ).toEqual([
      ["/api/v1/uploads", "space:shared", "file:movies", "Heat (1995).mkv"],
      ["/api/v1/uploads", "space:shared", "file:movies", "Heat (1995).zh.srt"],
    ]);
    const headers: Record<string, string> = {};
    await tus.uploads[0].options.onBeforeRequest({
      getMethod: () => "POST",
      getURL: () => "/api/v1/uploads",
      setHeader: (name: string, value: string) => {
        headers[name] = value;
      },
    });
    expect(headers["X-CSRF-Token"]).toBe("csrf");
    act(() => {
      for (const upload of tus.uploads) upload.options.onSuccess();
    });
    await waitFor(() => expect(within(dialog).getAllByText("已上传")).toHaveLength(2));
    await user.click(within(dialog).getByRole("button", { name: "完成" }));
    expect(screen.queryByRole("dialog", { name: "上传视频" })).toBeNull();
  });

  it("uploads a show folder whose folders the NAS creates and keeps files that already exist", async () => {
    serve([library]);
    const user = userEvent.setup();
    render(<MediaCenter userId="user:admin" isAdmin />);
    const nav = await screen.findByRole("navigation", { name: "影视中心导航" });
    await user.click(within(nav).getByRole("button", { name: /电视剧/ }));
    await user.click(await screen.findByRole("button", { name: "上传" }));
    const dialog = await screen.findByRole("dialog", { name: "上传视频" });
    expect(within(dialog).getByText(/才会识别为剧集/)).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText("选择要上传的文件夹"), {
      target: {
        files: [
          withPath(new File(["e1"], "三体 S01E01.mp4"), "三体/Season 1/三体 S01E01.mp4"),
          withPath(new File(["p"], "poster.jpg"), "三体/poster.jpg"),
          withPath(new File(["junk"], ".DS_Store"), "三体/.DS_Store"),
        ],
      },
    });
    expect(within(dialog).getByText("三体/Season 1 · 2 B")).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "上传 2 个文件" }));
    // The NAS creates or reuses each folder of the upload as the signed-in user. The page creates none
    // itself: creating folders is left unserved, so a request for one fails the test.
    expect(
      tus.uploads.map((upload) => [upload.metadata.parentId, upload.metadata.relativePath, upload.metadata.filename]),
    ).toEqual([
      ["file:films", "三体/Season 1", "三体 S01E01.mp4"],
      ["file:films", "三体", "poster.jpg"],
    ]);
    // A file already there is left alone, without asking.
    act(() => {
      tus.uploads[1].fail(409, "name_conflict");
      tus.uploads[0].options.onSuccess();
    });
    expect(await within(dialog).findByText("同名文件已存在，未覆盖")).toBeTruthy();
    expect(within(dialog).getByText("已上传 1 个，1 个已存在")).toBeTruthy();
  });

  it("keeps uploading to a library chosen from its card after the dialog closes", async () => {
    serve([library]);
    const user = userEvent.setup();
    render(<MediaCenter userId="user:admin" isAdmin />);
    const nav = await screen.findByRole("navigation", { name: "影视中心导航" });
    await user.click(within(nav).getByRole("button", { name: /媒体库/ }));
    await user.click(await screen.findByRole("button", { name: "家庭影院的操作" }));
    await user.click(screen.getByRole("menuitem", { name: "上传到此媒体库" }));
    const dialog = await screen.findByRole("dialog", { name: "上传视频" });
    fireEvent.change(within(dialog).getByLabelText("选择要上传的文件"), {
      target: { files: [new File(["clip"], "Up (2009).mp4")] },
    });
    await user.click(within(dialog).getByRole("button", { name: "上传 1 个文件" }));
    act(() => {
      tus.uploads[0].options.onProgress(1, 4);
    });
    expect(await within(dialog).findByText("25%")).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "在后台上传" }));
    expect(screen.queryByRole("dialog", { name: "上传视频" })).toBeNull();
    expect(screen.getByRole("button", { name: /正在上传，已完成 25%/ }).textContent).toContain("上传中 1/1");
    await act(async () => {
      tus.uploads[0].options.onSuccess();
    });
    expect(await screen.findByText("已上传 1 个文件，新视频稍后出现在影视中心")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /正在上传/ })).toBeNull();
    expect(tus.uploads[0].metadata.parentId).toBe("file:films");
  });

  // Uploads that finish together refresh the libraries while a load is
  // still running. A second poll left behind outlived the panel and fired
  // after the tests had ended (CI, 2026-10-14).
  it("stops polling libraries when it closes, even after overlapping refreshes", async () => {
    const polls = new Set<number>();
    const setTimer = window.setTimeout.bind(window);
    const clearTimer = window.clearTimeout.bind(window);
    vi.spyOn(window, "setTimeout").mockImplementation(((handler: TimerHandler, delay?: number, ...rest: unknown[]) => {
      const id = setTimer(handler, delay, ...rest);
      // The library poll waits 3 or 20 seconds; no other media timer does.
      if (delay === 3000 || delay === 20_000) polls.add(id);
      return id;
    }) as typeof window.setTimeout);
    vi.spyOn(window, "clearTimeout").mockImplementation(((id?: number) => {
      polls.delete(id as number);
      clearTimer(id);
    }) as typeof window.clearTimeout);
    serve([library]);
    const user = userEvent.setup();
    const { unmount } = render(<MediaCenter userId="user:admin" isAdmin />);
    const nav = await screen.findByRole("navigation", { name: "影视中心导航" });
    await user.click(within(nav).getByRole("button", { name: /媒体库/ }));
    await user.click(await screen.findByRole("button", { name: "家庭影院的操作" }));
    await user.click(screen.getByRole("menuitem", { name: "上传到此媒体库" }));
    const dialog = await screen.findByRole("dialog", { name: "上传视频" });
    fireEvent.change(within(dialog).getByLabelText("选择要上传的文件"), {
      target: { files: [new File(["a"], "Up (2009).mp4"), new File(["b"], "Coco (2017).mp4")] },
    });
    await user.click(within(dialog).getByRole("button", { name: "上传 2 个文件" }));
    await act(async () => {
      for (const upload of tus.uploads) upload.options.onSuccess();
    });
    await waitFor(() => expect(within(dialog).getAllByText("已上传")).toHaveLength(2));

    unmount();
    expect(polls.size).toBe(0);
  });

  it("renames a film's file from its card, keeping the extension", async () => {
    serve([library], { videos: [detail(film)] });
    // The first try finds a file of that name already there.
    const renames = renamesFilm(1);
    server.use(renames.handler);
    const user = userEvent.setup();
    render(<MediaCenter userId="user:admin" isAdmin />);
    const recent = await screen.findByRole("region", { name: "最近添加" });
    await user.click(within(recent).getByRole("button", { name: "盗火线的更多操作" }));
    await user.click(screen.getByRole("menuitem", { name: "重命名片源…" }));
    const dialog = await screen.findByRole("dialog", { name: "重命名片源" });
    const input = await within(dialog).findByRole("textbox", { name: "新文件名" });
    expect((input as HTMLInputElement).value).toBe("Heat (1995)");
    expect(within(dialog).getByText(".mkv")).toBeTruthy();
    await user.clear(input);
    await user.type(input, "盗火线 (1995)");
    await user.click(within(dialog).getByRole("button", { name: "重命名" }));
    expect(await within(dialog).findByText("这个文件夹里已经有同名的文件。")).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "重命名" }));
    expect(await screen.findByText("已重命名为“盗火线 (1995).mkv”，正在重新识别片名")).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "重命名片源" })).toBeNull();
    expect(renames.sent).toEqual([
      { videoId: "video:heat", fileName: "盗火线 (1995).mkv" },
      { videoId: "video:heat", fileName: "盗火线 (1995).mkv" },
    ]);
  });

  it("renames a film's file with a double-click on its title", async () => {
    serve([library], { videos: [detail(film)] });
    const renames = renamesFilm();
    server.use(renames.handler);
    const user = userEvent.setup();
    render(<MediaCenter userId="user:admin" isAdmin />);
    await user.click(
      within(await screen.findByRole("region", { name: "最近添加" })).getByRole("button", { name: "打开盗火线" }),
    );
    const heading = await screen.findByRole("heading", { level: 1, name: /盗火线/ });

    // The title turns into the file name, without its extension.
    await user.dblClick(heading);
    let input = within(heading).getByRole("textbox", { name: "重命名片源" }) as HTMLInputElement;
    expect(input.value).toBe("Heat (1995)");
    expect(within(heading).getByText(".mkv")).toBeTruthy();
    await user.type(input, "{Escape}");
    expect(within(heading).queryByRole("textbox")).toBeNull();
    expect(renames.sent).toHaveLength(0);

    await user.dblClick(heading);
    input = within(heading).getByRole("textbox", { name: "重命名片源" }) as HTMLInputElement;
    await user.clear(input);
    // Keys that pick or confirm a pinyin candidate neither save nor cancel.
    await user.type(input, "盗火线");
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
    fireEvent.keyDown(input, { key: "Escape", isComposing: true });
    await user.type(input, " (1995){Enter}");
    expect(await screen.findByText("已重命名为“盗火线 (1995).mkv”，正在重新识别片名")).toBeTruthy();
    expect(renames.sent).toEqual([{ videoId: "video:heat", fileName: "盗火线 (1995).mkv" }]);
    expect(within(heading).queryByRole("textbox")).toBeNull();
  });

  it("renames a whole show and an episode's file in place", async () => {
    const episode = (number: number): Episode => ({
      id: `video:blossoms-${number}`,
      season: 1,
      episode: number,
      title: `第 ${number} 集`,
      addedAt: "2026-10-08T00:00:00Z",
      artwork: art,
      duration: 2700,
      file: `繁花.S01E0${number}.mkv`,
    });
    const blossoms: ShowDetail = {
      ...show,
      collections: [],
      folder: "繁花 (2023)",
      next: episode(1),
      seasonList: [{ number: 1, episodes: [episode(1), episode(2)] }],
    };
    const showRenames: Array<{ showId: string; name: string }> = [];
    const fileRenames: Array<{ videoId: string; fileName: string }> = [];
    serve([library], { shows: [blossoms] });
    server.use(
      http.patch("/api/v1/media/shows/{showId}", async ({ params, request, response }) => {
        showRenames.push({ showId: params.showId, ...(await request.json()) });
        return response(200).json({ ...blossoms, folder: "Blossoms Shanghai (2023)" });
      }),
      http.patch("/api/v1/media/videos/{videoId}", async ({ params, request, response }) => {
        fileRenames.push({ videoId: params.videoId, ...(await request.json()) });
        return response(200).json(
          detail(
            { ...film, id: "video:blossoms-1" },
            { file: { name: "繁花 第一集.mkv", folder: "影视/繁花 (2023)", sizeBytes: 1e9, modifiedAt: "" } },
          ),
        );
      }),
    );
    const user = userEvent.setup();
    render(<MediaCenter userId="user:admin" isAdmin />);
    await user.click(
      within(await screen.findByRole("region", { name: "最近添加" })).getByRole("button", { name: "打开繁花" }),
    );
    const heading = await screen.findByRole("heading", { level: 1, name: /繁花/ });

    // The show's name is its folder's, year and all.
    await user.dblClick(heading);
    const input = within(heading).getByRole("textbox", { name: "重命名剧集" }) as HTMLInputElement;
    expect(input.value).toBe("繁花 (2023)");
    expect(within(heading).getByText("剧集文件夹和带剧名的各集文件一起改名")).toBeTruthy();
    await user.clear(input);
    await user.type(input, "Blossoms Shanghai (2023){Enter}");
    expect(await screen.findByText("已重命名为“Blossoms Shanghai (2023)”，正在重新整理剧集")).toBeTruthy();
    expect(showRenames).toEqual([{ showId: "show:blossoms", name: "Blossoms Shanghai (2023)" }]);

    // An episode's title renames its file.
    const episodes = screen.getByRole("list");
    await user.dblClick(within(episodes).getByText("第 1 集"));
    const file = within(episodes).getByRole("textbox", { name: "重命名片源" }) as HTMLInputElement;
    expect(file.value).toBe("繁花.S01E01");
    await user.clear(file);
    await user.type(file, "繁花 第一集");
    fireEvent.blur(file);
    expect(await screen.findByText("已重命名为“繁花 第一集.mkv”，正在重新识别片名")).toBeTruthy();
    expect(fileRenames).toEqual([{ videoId: "video:blossoms-1", fileName: "繁花 第一集.mkv" }]);
  });

  it("picks a library and an order from the page's dropdowns", async () => {
    const kids: MediaLibrary = { ...library, id: "library:kids", name: "少儿", covers: [] };
    const lists = listed();
    serve([library, kids], { titles: lists.titles });
    const movieLists = () => lists.queries.filter((query) => query.get("category") === "movie");
    const user = userEvent.setup();
    render(<MediaCenter userId="user:admin" isAdmin />);
    const nav = await screen.findByRole("navigation", { name: "影视中心导航" });
    await user.click(within(nav).getByRole("button", { name: /电影/ }));

    await user.click(await screen.findByRole("button", { name: "媒体库：全部媒体库" }));
    const libraries = screen.getByRole("listbox", { name: "媒体库" });
    expect(
      within(libraries)
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual(["全部媒体库", "家庭影院", "少儿"]);
    await user.click(within(libraries).getByRole("option", { name: "少儿" }));
    expect(screen.queryByRole("listbox")).toBeNull();
    await waitFor(() => expect(movieLists().some((query) => query.get("library") === "library:kids")).toBe(true));

    // The keyboard opens the list at the current choice and moves through it.
    screen.getByRole("button", { name: "排序：最近添加" }).focus();
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement?.textContent).toBe("最近添加");
    await user.keyboard("{ArrowDown}{Enter}");
    expect(await screen.findByRole("button", { name: "排序：名称" })).toBe(document.activeElement);
    await waitFor(() =>
      expect(
        movieLists().some((query) => query.get("sort") === "name" && query.get("library") === "library:kids"),
      ).toBe(true),
    );
  });

  it("asks before marking a whole show forgets how far it was watched", async () => {
    const seen = { position: 0, duration: 2700, watched: true };
    const half = { position: 900, duration: 2700, watched: false };
    const blossoms = (...progress: Array<typeof seen | undefined>): ShowDetail => ({
      ...show,
      episodes: progress.length,
      watchedEpisodes: progress.filter((item) => item?.watched).length,
      collections: [],
      seasonList: [
        {
          number: 1,
          episodes: progress.map((item, index) => ({
            id: `video:blossoms-${index + 1}`,
            season: 1,
            episode: index + 1,
            title: `第 ${index + 1} 集`,
            addedAt: "2026-10-08T00:00:00Z",
            artwork: art,
            duration: 2700,
            progress: item,
          })),
        },
      ],
    });
    const shows = [blossoms(undefined, undefined, undefined)];
    const marks: Array<{ titleId: string; watched: boolean }> = [];
    serve([library], { shows });
    server.use(
      http.put("/api/v1/media/titles/{titleId}/watched", async ({ params, request, response }) => {
        const { watched } = await request.json();
        marks.push({ titleId: params.titleId, watched });
        shows[0] = watched ? blossoms(seen, seen, seen) : blossoms(undefined, undefined, undefined);
        return response(204).empty();
      }),
    );
    const user = userEvent.setup();
    render(<MediaCenter userId="user:admin" isAdmin />);
    const recent = await screen.findByRole("region", { name: "最近添加" });

    // Half an episode is all there is to lose; only the episodes know of it.
    shows[0] = blossoms(half, undefined, undefined);
    await user.click(within(recent).getByRole("button", { name: "繁花的更多操作" }));
    await user.click(await screen.findByRole("menuitem", { name: "标记为已看" }));
    let question = await screen.findByRole("dialog", { name: "把“繁花”全部标记为已看？" });
    expect(question.textContent).toContain("共 3 集，1 集看到一半。标记后 3 集都算已看，现在的观看进度不能恢复。");
    await user.click(within(question).getByRole("button", { name: "取消" }));
    expect(marks).toEqual([]);

    shows[0] = blossoms(seen, half, undefined);
    await user.click(within(recent).getByRole("button", { name: "打开繁花" }));
    await user.click(await screen.findByRole("button", { name: "全部标记为已看" }));
    question = await screen.findByRole("dialog", { name: "把“繁花”全部标记为已看？" });
    expect(question.textContent).toContain("共 3 集，已看 1 集，1 集看到一半。");
    await user.click(within(question).getByRole("button", { name: "全部标记为已看" }));
    await waitFor(() => expect(marks).toEqual([{ titleId: show.id, watched: true }]));

    await user.click(await screen.findByRole("button", { name: "全部标记为未看" }));
    question = await screen.findByRole("dialog", { name: "把“繁花”全部标记为未看？" });
    expect(question.textContent).toContain("3 集的已看记录会清除，不能恢复。");
    await user.click(within(question).getByRole("button", { name: "全部标记为未看" }));
    await waitFor(() => expect(marks).toHaveLength(2));

    // Nothing watched, nothing to lose.
    await user.click(await screen.findByRole("button", { name: "全部标记为已看" }));
    await waitFor(() => expect(marks).toHaveLength(3));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("picks another episode or another film without leaving the player", async () => {
    const episode = (number: number): Episode => ({
      id: `video:blossoms-${number}`,
      season: 1,
      episode: number,
      title: `第 ${number} 集`,
      addedAt: "2026-10-08T00:00:00Z",
      artwork: art,
      duration: 2700,
    });
    const blossoms: ShowDetail = {
      ...show,
      collections: [],
      next: episode(2),
      seasonList: [{ number: 1, episodes: [episode(1), episode(2), episode(3)] }],
    };
    const playing: VideoDetail = detail({
      ...film,
      id: "video:blossoms-2",
      type: "episode",
      title: "第 2 集",
      showId: show.id,
      showTitle: "繁花",
      season: 1,
      episode: 2,
    });
    const lists = listed();
    serve([library], {
      titles: lists.titles,
      videos: [playing],
      shows: [blossoms],
      playback: (videoId) =>
        videoId === playing.id ? playback("/api/v1/media/videos/video%3Ablossoms-2/file") : undefined,
    });
    const navigate = vi.fn();
    const user = userEvent.setup();
    render(
      <Player
        request={{ videoId: "video:blossoms-2" }}
        onClose={() => undefined}
        onNavigate={navigate}
        onSaved={() => undefined}
      />,
    );
    const player = await screen.findByRole("dialog", { name: "播放 繁花" });

    await user.click(within(player).getByRole("button", { name: "选集" }));
    const episodes = await within(player).findByRole("list", { name: "剧集" });
    const rows = within(episodes).getAllByRole("button");
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringContaining("S1 · E1"),
      expect.stringContaining("正在播放"),
      expect.stringContaining("S1 · E3"),
    ]);
    await user.click(rows[2]);
    expect(navigate).toHaveBeenLastCalledWith("video:blossoms-3");

    // The library tab lists the library's titles; a film plays at once.
    await user.click(within(player).getByRole("button", { name: "选集" }));
    await user.click(await within(player).findByRole("tab", { name: "片库" }));
    await user.click(within(player).getByRole("button", { name: "电影" }));
    const films = await within(player).findByRole("list", { name: "影片" });
    await waitFor(() =>
      expect(
        lists.queries.some((query) => query.get("category") === "movie" && query.get("library") === "library:films"),
      ).toBe(true),
    );
    await user.click(within(films).getByRole("button", { name: /盗火线/ }));
    expect(navigate).toHaveBeenLastCalledWith("video:heat");
    expect(within(player).queryByRole("complementary")).toBeNull();
  });

  it("plays an episode pressed anywhere on its row, its title after a moment", async () => {
    const episode = (number: number): Episode => ({
      id: `video:blossoms-${number}`,
      season: 1,
      episode: number,
      title: `第 ${number} 集`,
      addedAt: "2026-10-08T00:00:00Z",
      artwork: art,
      duration: 2700,
      file: `繁花.S01E0${number}.mkv`,
    });
    const blossoms: ShowDetail = {
      ...show,
      collections: [],
      folder: "繁花 (2023)",
      next: episode(1),
      seasonList: [{ number: 1, episodes: [episode(1), episode(2)] }],
    };
    const episodeOfShow = /^video:blossoms-\d$/;
    // The videos whose playback the player asked for.
    const opened: string[] = [];
    serve([library], {
      shows: [blossoms],
      videos: (videoId) =>
        episodeOfShow.test(videoId)
          ? detail({
              ...film,
              id: "video:blossoms-2",
              type: "episode",
              title: "第 2 集",
              showId: show.id,
              showTitle: "繁花",
              season: 1,
              episode: 2,
            })
          : undefined,
      playback: (videoId) => {
        if (!episodeOfShow.test(videoId)) return undefined;
        opened.push(videoId);
        return playback("/api/v1/media/videos/x/file");
      },
    });
    const user = userEvent.setup();
    render(<MediaCenter userId="user:admin" isAdmin />);
    await user.click(
      within(await screen.findByRole("region", { name: "最近添加" })).getByRole("button", { name: "打开繁花" }),
    );
    const episodes = await screen.findByRole("list");

    await user.click(within(episodes).getAllByText("45 分钟")[1]);
    await waitFor(() => expect(opened).toEqual(["video:blossoms-2"]));
    await act(async () => {
      fireEvent.keyDown(await screen.findByRole("dialog", { name: /播放/ }), { key: "Escape" });
    });

    // A double press on a title renames it and plays nothing.
    await user.dblClick(within(episodes).getByText("第 1 集"));
    expect(within(episodes).getByRole("textbox", { name: "重命名片源" })).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(opened).toHaveLength(1);
  });

  it("keeps the keyboard on the player after the next episode loads", async () => {
    const episode = (number: number): VideoDetail =>
      detail(
        {
          ...film,
          id: `video:blossoms-${number}`,
          type: "episode",
          title: `第 ${number} 集`,
          showId: show.id,
          showTitle: "繁花",
          season: 1,
          episode: number,
        },
        { nextId: `video:blossoms-${number + 1}` },
      );
    serve([library], {
      videos: (videoId) => {
        const match = /^video:blossoms-(\d)$/.exec(videoId);
        return match ? episode(Number(match[1])) : undefined;
      },
      playback: (videoId) =>
        /^video:blossoms-\d$/.test(videoId) ? playback("/api/v1/media/videos/x/file") : undefined,
    });
    const play = vi.mocked(HTMLMediaElement.prototype.play);
    const { rerender } = render(
      <Player
        request={{ videoId: "video:blossoms-1" }}
        onClose={() => undefined}
        onNavigate={() => undefined}
        onSaved={() => undefined}
      />,
    );
    const player = await screen.findByRole("dialog", { name: "播放 繁花" });
    // The viewer last pressed the episode button, which goes away while the next episode loads.
    within(player).getByRole("button", { name: "选集" }).focus();
    rerender(
      <Player
        request={{ videoId: "video:blossoms-2" }}
        onClose={() => undefined}
        onNavigate={() => undefined}
        onSaved={() => undefined}
      />,
    );
    await waitFor(() => expect(within(player).getByText("S1 · E2")).toBeTruthy());
    expect(document.activeElement).toBe(player);
    const before = play.mock.calls.length;
    fireEvent.keyDown(document.activeElement!, { key: " " });
    await waitFor(() => expect(play.mock.calls.length).toBe(before + 1));
    // A key leaves a notice of what it did.
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(within(player).getByText("音量 90%")).toBeTruthy();
  });

  it("keeps the subtitle picked on one episode for the next, and keeps it off once turned off", async () => {
    // Each episode names its tracks with IDs of its own.
    const episode = (number: number): VideoDetail =>
      detail(
        {
          ...film,
          id: `video:blossoms-${number}`,
          type: "episode",
          title: `第 ${number} 集`,
          showId: show.id,
          showTitle: "繁花",
          season: 1,
          episode: number,
        },
        {
          nextId: `video:blossoms-${number + 1}`,
          subtitles: [
            { id: `e${number}-en`, label: "English", language: "en", external: false, default: true },
            { id: `e${number}-zh`, label: "简体中文", language: "zh-Hans", external: true },
          ],
        },
      );
    serve([library], {
      videos: (videoId) => {
        const match = /^video:blossoms-(\d)$/.exec(videoId);
        return match ? episode(Number(match[1])) : undefined;
      },
      playback: (videoId) =>
        /^video:blossoms-\d$/.test(videoId) ? playback("/api/v1/media/videos/x/file") : undefined,
    });
    const user = userEvent.setup();
    const shown = (videoId: string) => (
      <Player request={{ videoId }} onClose={() => undefined} onNavigate={() => undefined} onSaved={() => undefined} />
    );
    const { rerender } = render(shown("video:blossoms-1"));
    const player = await screen.findByRole("dialog", { name: "播放 繁花" });
    const track = () => player.querySelector("track")?.getAttribute("src");
    await waitFor(() => expect(track()).toBe("/api/v1/media/videos/video%3Ablossoms-1/subtitles/e1-en"));

    await user.click(within(player).getByRole("button", { name: "字幕" }));
    await user.click(within(player).getByRole("menuitemradio", { name: /简体中文/ }));
    rerender(shown("video:blossoms-2"));
    await waitFor(() => expect(within(player).getByText("S1 · E2")).toBeTruthy());
    expect(track()).toBe("/api/v1/media/videos/video%3Ablossoms-2/subtitles/e2-zh");

    await user.click(within(player).getByRole("button", { name: "字幕" }));
    await user.click(within(player).getByRole("menuitemradio", { name: "关闭字幕" }));
    rerender(shown("video:blossoms-3"));
    await waitFor(() => expect(within(player).getByText("S1 · E3")).toBeTruthy());
    expect(track()).toBeUndefined();
  });

  it("starts a video with the subtitle most like the one picked before", () => {
    const tracks = [
      { id: "a", label: "简体中文", language: "zh-Hans", external: false },
      { id: "b", label: "简体中文", language: "zh-Hans", external: true },
      { id: "c", label: "English", language: "en", external: false, default: true },
      { id: "d", label: "导演评论", external: false },
    ];
    // With nothing picked, the video's default track.
    expect(subtitleFor(tracks)).toBe("c");
    // The same language from the same kind of source, else any source.
    expect(subtitleFor(tracks, { language: "zh-Hans", label: "中文", external: true })).toBe("b");
    expect(subtitleFor(tracks.slice(0, 1), { language: "zh-Hans", label: "中文", external: true })).toBe("a");
    // A track without a language is known by its name.
    expect(subtitleFor(tracks, { label: "导演评论", external: false })).toBe("d");
    // A language this video lacks falls back to its default.
    expect(subtitleFor(tracks, { language: "ja", label: "日本語", external: true })).toBe("c");
    // A subtitle file's en is the video's own eng, and its zh-Hans is chi
    // when no track says which script.
    const embedded = [
      { id: "j", label: "日本語", language: "jpn", external: false, default: true },
      { id: "e", label: "English", language: "eng", external: false },
      { id: "z", label: "中文", language: "chi", external: false },
    ];
    expect(subtitleFor(embedded, { language: "en", label: "English", external: true })).toBe("e");
    expect(subtitleFor(embedded, { language: "zh-Hans", label: "简体中文", external: true })).toBe("z");
    // Among tracks of one language, the one of the same name.
    const twins = [
      { id: "s", label: "简体中文", language: "chi", external: false },
      { id: "t", label: "繁体中文", language: "chi", external: false },
      { id: "f", label: "Forced", language: "eng", external: false },
      { id: "l", label: "Full", language: "eng", external: false },
      { id: "x", label: "繁体中文", language: "chi", external: true },
    ];
    expect(subtitleFor(twins, { language: "chi", label: "繁体中文", external: false })).toBe("t");
    expect(subtitleFor(twins, { language: "eng", label: "Full", external: false })).toBe("l");
    // The same kind of source counts before the name, and the name decides
    // when only the other kind is left.
    expect(subtitleFor(twins, { language: "chi", label: "简体中文", external: true })).toBe("x");
    expect(subtitleFor(twins, { language: "eng", label: "Full", external: true })).toBe("l");
    // An undetermined language is no language: the name decides.
    expect(subtitleFor(embedded, { language: "und", label: "English", external: false })).toBe("e");
    expect(subtitleFor(tracks, "off")).toBe("off");
  });

  it("switches the player's library list between libraries", async () => {
    const kids: MediaLibrary = { ...library, id: "library:kids", name: "少儿", covers: [] };
    const playing: VideoDetail = detail(film);
    const lists = listed();
    serve([library, kids], {
      titles: lists.titles,
      videos: [playing],
      playback: (videoId) => (videoId === playing.id ? playback("/api/v1/media/videos/video%3Aheat/file") : undefined),
    });
    const lastList = () => lists.queries.at(-1);
    const user = userEvent.setup();
    render(
      <Player
        request={{ videoId: "video:heat" }}
        onClose={() => undefined}
        onNavigate={() => undefined}
        onSaved={() => undefined}
      />,
    );
    const player = await screen.findByRole("dialog", { name: "播放 盗火线" });
    await user.click(within(player).getByRole("button", { name: "片库" }));
    await waitFor(() => expect(lastList()?.get("library")).toBe("library:films"));

    // Pressing the library moves on to the next one.
    await user.click(await within(player).findByRole("button", { name: "媒体库：家庭影院，切换到少儿" }));
    await waitFor(() => expect(lastList()?.get("library")).toBe("library:kids"));
    expect(within(player).getByRole("button", { name: "媒体库：少儿，切换到全部媒体库" })).toBeTruthy();

    // Its arrows open every library to pick from.
    await user.click(within(player).getByRole("button", { name: "选择媒体库" }));
    const choices = within(player).getByRole("listbox", { name: "媒体库" });
    expect(within(choices).getByRole("option", { name: "少儿" }).getAttribute("aria-selected")).toBe("true");
    await user.click(within(choices).getByRole("option", { name: "全部媒体库" }));
    await waitFor(() => expect(lastList()?.has("library")).toBe(false));
    expect(within(player).getByRole("button", { name: "媒体库：全部媒体库，切换到家庭影院" })).toBeTruthy();
  });

  it.each(["late old source", "late old error", "current episode error"] as const)(
    "keeps the selected episode when a variant returns out of order (%s)",
    async (outcome) => {
      const chapter = (number: number): Episode => ({
        id: "video:blossoms-" + number,
        season: 1,
        episode: number,
        title: "第 " + number + " 集",
        addedAt: film.addedAt,
        artwork: art,
        duration: 2700,
      });
      const first = chapter(1);
      const second = chapter(2);
      const videoDetail = (episode: Episode, overrides: Partial<VideoDetail> = {}) =>
        detail({ ...film, ...episode, type: "episode", showId: show.id, showTitle: show.title }, overrides);
      const showDetail: ShowDetail = {
        ...show,
        collections: [],
        next: first,
        seasonList: [{ number: 1, episodes: [first, second] }],
      };
      const a = "/api/v1/media/videos/video%3Ablossoms-1";
      const b = "/api/v1/media/videos/video%3Ablossoms-2";
      const qualities: MediaPlayback["qualities"] = ["original", "720p", "480p"];
      const playbackReads = vi.spyOn(await import("./api"), "getPlayback");
      const variant = vi.fn();
      let release = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      serve([library], {
        videos: [
          videoDetail(first, {
            nextId: second.id,
            audio: [
              { index: 0, label: "英语", codec: "AAC", default: true },
              { index: 1, label: "国语", codec: "AAC", default: false },
            ],
          }),
          videoDetail(second),
        ],
        shows: [showDetail],
      });
      server.use(
        http.get("/api/v1/media/videos/{videoId}/playback", async ({ params, query, response }) => {
          if (params.videoId === second.id) {
            if (outcome === "current episode error") return response(423).json(apiError("media_busy"));
            return response(200).json(playback(b + "/file"));
          }
          const quality = query.get("quality");
          const audio = query.get("audio");
          if (quality === "original" && audio === "-1") {
            return response(200).json(playback(a + "/file", { qualities }));
          }
          variant(params.videoId, quality, audio);
          await held;
          if (outcome === "late old error") return response(404).json(apiError("not_found"));
          return response(200).json(
            playback(a + "/stream?mode=transcode&audio=0&quality=720p", {
              mode: "transcode",
              quality: "720p",
              qualities,
            }),
          );
        }),
      );
      const user = userEvent.setup();
      render(<MediaCenter userId="user:admin" isAdmin />);
      try {
        await user.click(
          within(await screen.findByRole("region", { name: "最近添加" })).getByRole("button", { name: "打开繁花" }),
        );
        await user.click(await screen.findByRole("button", { name: "播放 S1 · E1" }));
        const player = await screen.findByRole("dialog", { name: "播放 繁花" });
        const media = player.querySelector("video")!;
        expect(media.getAttribute("src")).toBe(a + "/file");
        await user.click(within(player).getByRole("button", { name: "播放设置" }));
        if (outcome === "late old error") {
          await user.click(within(player).getByRole("menuitem", { name: /音轨/ }));
          await user.click(within(player).getByRole("menuitemradio", { name: "国语" }));
          await waitFor(() => expect(variant).toHaveBeenCalledExactlyOnceWith(first.id, "original", "1"));
        } else {
          await user.click(within(player).getByRole("menuitem", { name: /画质/ }));
          await user.click(within(player).getByRole("menuitemradio", { name: /720p/ }));
          await waitFor(() => expect(variant).toHaveBeenCalledExactlyOnceWith(first.id, "720p", "0"));
        }

        await user.click(within(player).getByRole("button", { name: "下一集" }));
        const currentError = "设备正在为其他人转码，请稍后再试。";
        if (outcome === "current episode error") {
          expect(await within(player).findByRole("alert")).toHaveTextContent(currentError);
        } else {
          expect(await within(player).findByText("S1 · E2")).toBeVisible();
          expect(media.getAttribute("src")).toBe(b + "/file");
        }
        const acceptedSource = media.getAttribute("src");
        await act(async () => {
          release();
          await playbackReads.mock.results[1]?.value.catch(() => undefined);
        });

        if (outcome === "current episode error") {
          expect(within(player).getByRole("alert")).toHaveTextContent(currentError);
        } else {
          expect(within(player).getByText("S1 · E2")).toBeVisible();
          expect(within(player).queryByRole("alert")).toBeNull();
        }
        expect(media.getAttribute("src")).toBe(acceptedSource);
        expect(playbackReads.mock.calls.map(([id]) => id)).toEqual([first.id, first.id, second.id]);
      } finally {
        release();
      }
    },
  );

  it.each(["accepted", "rejected"] as const)("keeps the latest same-episode variant when it is %s", async (outcome) => {
    const episode = detail(film, {
      audio: [
        { index: 0, label: "英语", codec: "AAC", default: true },
        { index: 1, label: "国语", codec: "AAC", default: false },
      ],
    });
    const source = "/api/v1/media/videos/video%3Aheat";
    const qualities: MediaPlayback["qualities"] = ["original", "720p", "480p"];
    const chosen = vi.fn();
    const playbackReads = vi.spyOn(await import("./api"), "getPlayback");
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    serve([library], { videos: [episode] });
    server.use(
      http.get("/api/v1/media/videos/{videoId}/playback", async ({ params, query, response }) => {
        const quality = query.get("quality");
        if (quality === "original") return response(200).json(playback(source + "/file", { qualities, audio: 1 }));
        chosen(params.videoId, quality, query.get("audio"));
        if (quality === "720p") {
          await held;
        } else if (outcome === "rejected") {
          return response(423).json(apiError("media_busy"));
        }
        const variant = quality === "720p" ? "720p" : "480p";
        return response(200).json(
          playback(source + "/stream?mode=transcode&audio=1&quality=" + variant, {
            mode: "transcode",
            quality: variant,
            qualities,
            audio: 1,
          }),
        );
      }),
    );
    const user = userEvent.setup();
    render(<Player request={{ videoId: episode.id }} onClose={vi.fn()} onNavigate={vi.fn()} onSaved={vi.fn()} />);
    try {
      const player = await screen.findByRole("dialog", { name: "播放 盗火线" });
      const media = player.querySelector("video")!;
      media.currentTime = 95;
      const settings = within(player).getByRole("button", { name: "播放设置" });
      await user.click(settings);
      await user.click(within(player).getByRole("menuitem", { name: /倍速/ }));
      await user.click(within(player).getByRole("menuitemradio", { name: "1.5×" }));
      for (const quality of [/720p/, /480p/]) {
        await user.click(settings);
        await user.click(within(player).getByRole("menuitem", { name: /画质/ }));
        await user.click(within(player).getByRole("menuitemradio", { name: quality }));
        await waitFor(() => expect(chosen).toHaveBeenLastCalledWith(episode.id, quality.source, "1"));
      }

      const newest = source + "/stream?mode=transcode&audio=1&quality=480p&start=95.000";
      const currentError = "设备正在为其他人转码，请稍后再试。";
      if (outcome === "accepted") await waitFor(() => expect(media.getAttribute("src")).toBe(newest));
      else expect(await within(player).findByRole("alert")).toHaveTextContent(currentError);
      await act(async () => {
        release();
        expect(playbackReads.mock.calls[1]?.[1].signal?.aborted).toBe(true);
        await playbackReads.mock.results[1]?.value.catch(() => undefined);
      });

      if (outcome === "accepted") {
        expect(media.getAttribute("src")).toBe(newest);
        expect(media.playbackRate).toBe(1.5);
        expect(within(player).queryByRole("alert")).toBeNull();
      } else {
        expect(within(player).getByRole("alert")).toHaveTextContent(currentError);
        expect(media.getAttribute("src")).toBe(source + "/file");
      }
      expect(chosen.mock.calls).toEqual([
        [episode.id, "720p", "1"],
        [episode.id, "480p", "1"],
      ]);
    } finally {
      release();
    }
  });

  it("plays what a converted stream already holds and restarts it once after quick skips", async () => {
    const stream = "/api/v1/media/videos/video%3Adune/stream?mode=remux&audio=0&quality=original";
    serve([library], {
      videos: [detail(resuming)],
      playback: (videoId) =>
        videoId === resuming.id ? playback(stream, { mode: "remux", duration: 9300 }) : undefined,
    });
    const user = userEvent.setup();
    render(<MediaCenter userId="user:admin" isAdmin />);
    await user.click(
      within(await screen.findByRole("region", { name: "精选" })).getByRole("button", { name: /继续播放/ }),
    );
    const player = await screen.findByRole("dialog", { name: "播放 沙丘" });
    const video = player.querySelector("video")!;
    await waitFor(() => expect(video.getAttribute("src")).toBe(`${stream}&start=600.000`));
    // The stream, started at 10:00, has sent its first 30 seconds.
    let at = 0;
    Object.defineProperty(video, "currentTime", {
      configurable: true,
      get: () => at,
      set: (value: number) => {
        at = value;
      },
    });
    Object.defineProperty(video, "buffered", {
      configurable: true,
      get: () => ({ length: 1, start: () => 0, end: () => 30 }),
    });
    const sources: string[] = [];
    new MutationObserver(() => sources.push(video.getAttribute("src") ?? "")).observe(video, {
      attributes: true,
      attributeFilter: ["src"],
    });
    fireEvent.progress(video);
    // The progress bar draws each range that arrived as a span placed and sized along it.
    const ranges = Array.from(within(player).getByRole("slider", { name: "播放进度" }).querySelectorAll("span")).filter(
      (span) => span.style.left && span.style.width,
    );
    expect(ranges).toHaveLength(1);

    // Within what arrived, a skip plays from there at once.
    fireEvent.keyDown(player, { key: "ArrowRight" });
    expect(at).toBe(10);
    expect(within(player).queryByText(/跳转到/)).toBeNull();

    // Past it, three quick skips restart the stream once, where they end.
    fireEvent.keyDown(player, { key: "ArrowRight" });
    fireEvent.keyDown(player, { key: "ArrowRight" });
    fireEvent.keyDown(player, { key: "ArrowRight" });
    expect(at).toBe(20);
    expect(within(player).getByText("跳转到 10:40")).toBeTruthy();
    await waitFor(() => expect(video.getAttribute("src")).toBe(`${stream}&start=640.000`));
    expect(sources).toEqual([`${stream}&start=640.000`]);
  });
});

async function openWithExitProgress(mode: "direct" | "remux", start = 600) {
  const stream = `/api/v1/media/videos/video%3Adune/stream?mode=${mode}`;
  const writes: Array<{ id: string; position: number; duration: number }> = [];
  let position = start;
  let acknowledgeQuality!: () => void;
  const qualityRequested = new Promise<void>((resolve) => {
    acknowledgeQuality = resolve;
  });
  let releaseQuality!: () => void;
  const waitForQuality = new Promise<void>((resolve) => {
    releaseQuality = resolve;
  });
  serve([library], { videos: [detail(resuming), detail(film)] });
  server.use(
    http.get("/api/v1/media/videos/{videoId}/playback", async ({ params, request, response }) => {
      if (params.videoId !== resuming.id) return response(200).json(playback("/second.mp4"));
      if (new URL(request.url).searchParams.get("quality") === "720p") {
        acknowledgeQuality();
        await waitForQuality;
        return response(200).json(
          playback("/api/v1/media/videos/video%3Adune/stream?mode=transcode&quality=720p", {
            mode: "transcode",
            duration: 9300,
            quality: "720p",
            qualities: ["original", "720p"],
          }),
        );
      }
      return response(200).json(playback(stream, { mode, duration: 9300, qualities: ["original", "720p"] }));
    }),
    http.get("/api/v1/media/videos/{videoId}", ({ params, response }) =>
      response(200).json(
        params.videoId === resuming.id
          ? detail(resuming, { nextId: film.id, progress: { position, duration: 9300, watched: false } })
          : detail(film),
      ),
    ),
    http.put("/api/v1/media/videos/{videoId}/progress", async ({ params, request, response }) => {
      const { position: sentPosition, duration = 0 } = await request.json();
      writes.push({ id: params.videoId, position: sentPosition, duration });
      // The production service also stores 0 below the resume floor.
      const watched = duration > 0 && sentPosition >= 0.9 * duration;
      position = sentPosition >= 30 && !watched ? sentPosition : 0;
      return response(200).json({ position, duration, watched });
    }),
  );
  const user = userEvent.setup();
  const window = render(<MediaCenter userId="user:admin" isAdmin />);
  const open = async () => {
    const hero = await screen.findByRole("region", { name: "精选" });
    await user.click(within(hero).getByRole("button", { name: /继续播放/ }));
    const player = await screen.findByRole("dialog", { name: "播放 沙丘" });
    const video = player.querySelector("video")!;
    await waitFor(() => expect(video.getAttribute("src")).toContain(stream));
    return { player, video };
  };
  const { player, video } = await open();
  const close = async (mode: "button" | "escape" | "window" = "button") => {
    if (mode === "escape") fireEvent.keyDown(player, { key: "Escape" });
    else if (mode === "window") window.unmount();
    else await user.click(within(player).getByRole("button", { name: "退出播放" }));
    expect(screen.queryByRole("dialog", { name: "播放 沙丘" })).toBeNull();
  };
  return {
    user,
    player,
    video,
    writes,
    close,
    qualityRequested,
    releaseQuality,
    savedPosition: () => position,
  };
}

it.each(["button", "escape", "window"] as const)(
  "exit progress: direct playback %s saves an actual video sample with no pause",
  async (mode) => {
    const s = await openWithExitProgress("direct");
    fireEvent.playing(s.video);
    s.video.currentTime = 638;
    expect(s.writes).toHaveLength(0);
    await s.close(mode);
    await waitFor(() => expect(s.writes).toHaveLength(1));
    expect(s.writes).toEqual([{ id: "video:dune", position: 638, duration: 9300 }]);
  },
);
it("exit progress: remux keeps source offset plus elapsed time after periodic write", async () => {
  const s = await openWithExitProgress("remux");
  fireEvent.playing(s.video);
  Object.defineProperty(s.video, "paused", { configurable: true, get: () => false });
  s.video.currentTime = 32;
  fireEvent.timeUpdate(s.video);
  await waitFor(() => expect(s.writes.map((entry) => entry.position)).toEqual([632]));
  s.video.currentTime = 37;
  await s.close("escape");
  await waitFor(() => expect(s.writes).toHaveLength(2));
  expect(s.writes.map((entry) => entry.position)).toEqual([632, 637]);
});
it("exit progress: explicit start over can save zero", async () => {
  const s = await openWithExitProgress("direct");
  fireEvent.playing(s.video);
  s.video.currentTime = 632;
  await s.user.click(within(s.player).getByRole("button", { name: "从头播放" }));
  expect(s.video.currentTime).toBe(0);
  await s.close();
  await waitFor(() => expect(s.writes.map((entry) => entry.position)).toEqual([0]));
});
it("exit progress: ended write stays watched and is not replayed on exit", async () => {
  const s = await openWithExitProgress("direct");
  fireEvent.playing(s.video);
  s.video.currentTime = 9300;
  fireEvent.ended(s.video);
  await waitFor(() => expect(s.writes.map((entry) => entry.position)).toEqual([9300]));
  await s.close();
  expect(s.writes.map((entry) => entry.position)).toEqual([9300]);
});
it("exit progress: never-played video doesn't create an exit write", async () => {
  const s = await openWithExitProgress("direct");
  await s.close();
  expect(s.writes).toHaveLength(0);
});

it.each([false, true])("exit progress: keeps A and B separate when B played: %s", async (played) => {
  const { user, player, video, writes, close } = await openWithExitProgress("remux");
  fireEvent.playing(video);
  video.currentTime = 37;
  expect(writes).toEqual([]);

  await user.click(within(player).getByRole("button", { name: "片库" }));
  const titles = await within(player).findByRole("list", { name: "影片" });
  await user.click(within(titles).getByRole("button", { name: /盗火线/ }));
  const second = await screen.findByRole("dialog", { name: "播放 盗火线" });
  const secondVideo = second.querySelector("video")!;
  expect(secondVideo.getAttribute("src")).toBe("/second.mp4");
  if (played) {
    secondVideo.currentTime = 0;
    fireEvent.playing(secondVideo);
    secondVideo.currentTime = 64;
  }
  await close("window");

  const expected = [{ id: "video:dune", position: 637, duration: 9300 }];
  if (played) expected.push({ id: "video:heat", position: 64, duration: 10200 });
  await waitFor(() => expect(writes).toHaveLength(expected.length));
  expect(writes).toEqual(expected);
});

it.each([
  { transition: "playing", position: 641 },
  { transition: "loading", position: 640 },
  { transition: "metadata", position: 640 },
  { transition: "metadata at the resume floor", position: 33 },
  { transition: "pause before playing", position: 640 },
  { transition: "next before playing", position: 640 },
  { transition: "paused", position: 641 },
] as const)(
  "exit progress: samples the correct clock after a quality switch ($transition)",
  async ({ transition, position }) => {
    const nearResumeFloor = transition === "metadata at the resume floor";
    const startedAt = nearResumeFloor ? 0 : 600;
    const atSelection = nearResumeFloor ? 29 : 37;
    const atSwap = nearResumeFloor ? 33 : 40;
    const { user, player, video, writes, close, qualityRequested, releaseQuality, savedPosition } =
      await openWithExitProgress("remux", startedAt);
    const oldURL = video.src;
    Object.defineProperty(video, "currentSrc", { configurable: true, value: oldURL });
    Object.defineProperty(video, "paused", { configurable: true, value: false });
    fireEvent.playing(video);
    video.currentTime = atSelection; // no timeupdate or pause before swapping the source
    await user.click(within(player).getByRole("button", { name: "播放设置" }));
    await user.click(within(player).getByRole("menuitem", { name: /画质/ }));
    await user.click(within(player).getByRole("menuitemradio", { name: /720p/ }));
    await qualityRequested;
    video.currentTime = atSwap; // the old source kept playing while the request was pending
    releaseQuality();
    const variantStart = (startedAt + atSelection).toFixed(3);
    await waitFor(() => expect(video.getAttribute("src")).toContain(`quality=720p&start=${variantStart}`));
    expect(writes).toEqual([]);

    if (transition !== "loading") {
      Object.defineProperty(video, "currentSrc", { configurable: true, value: video.src });
      const playing = transition === "playing" || transition === "paused";
      video.currentTime = playing ? 4 : 0;
      fireEvent.loadedMetadata(video);
      if (playing) fireEvent.playing(video);
    } else {
      // New src has committed but a new clock is not yet available; jsdom (and
      // a retiring source) can still report its previous local time of 40.
      expect(video.currentSrc).toBe(oldURL);
      expect(video.currentTime).toBe(40);
    }
    if (transition === "next before playing") {
      await user.click(within(player).getByRole("button", { name: "下一集" }));
    } else if (transition === "paused" || transition === "pause before playing") {
      Object.defineProperty(video, "paused", { configurable: true, value: true });
      fireEvent.pause(video);
    } else await close("window");
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes).toEqual([{ id: "video:dune", position, duration: 9300 }]);
    expect(savedPosition()).toBe(position);
  },
);

it("exit progress: a retiring stream cannot undo a pending forward skip", async () => {
  const { player, video, writes, close } = await openWithExitProgress("remux");
  fireEvent.playing(video);
  video.currentTime = 37;
  fireEvent.keyDown(player, { key: "ArrowRight" });
  fireEvent.playing(video);
  await close("window");
  await waitFor(() => expect(writes.map((entry) => entry.position)).toEqual([647]));
});

it("exit progress: preserves an explicit converted restart at zero before the new stream plays", async () => {
  const { user, player, video, writes, close } = await openWithExitProgress("remux");
  fireEvent.playing(video);
  video.currentTime = 37;
  await user.click(within(player).getByRole("button", { name: "从头播放" }));
  await waitFor(() => expect(video.getAttribute("src")).toContain("start=0.000"));
  expect(writes).toEqual([]);
  await close("window");

  await waitFor(() => expect(writes.map((entry) => entry.position)).toEqual([0]));
});

it.each([
  { mode: "direct", restart: "before metadata", target: 0 },
  { mode: "direct", restart: "after metadata", target: 0 },
  { mode: "direct", restart: false, target: 649 },
  { mode: "remux", restart: false, target: 649 },
] as const)(
  "exit progress: keeps an explicit seek to $target on the $mode replacement (restart $restart)",
  async ({ mode, restart, target }) => {
    const { user, player, video, writes, close, qualityRequested, releaseQuality } = await openWithExitProgress(mode);
    Object.defineProperty(video, "currentSrc", { configurable: true, get: () => video.src });
    Object.defineProperty(video, "paused", { configurable: true, value: false });
    fireEvent.playing(video);
    video.currentTime = mode === "direct" ? 637 : 37;
    for (const quality of [/720p/, /原画/]) {
      await user.click(within(player).getByRole("button", { name: "播放设置" }));
      await user.click(within(player).getByRole("menuitem", { name: /画质/ }));
      await user.click(within(player).getByRole("menuitemradio", { name: quality }));
      if (quality.source === "720p") {
        await qualityRequested;
        releaseQuality();
        await waitFor(() => expect(video.getAttribute("src")).toContain("quality=720p&start=637.000"));
        video.currentTime = 2;
        fireEvent.playing(video);
        if (!restart) {
          Object.defineProperty(video, "paused", { configurable: true, value: true });
          fireEvent.pause(video);
          await waitFor(() => expect(writes.map((entry) => entry.position)).toEqual([639]));
        }
      }
    }
    await waitFor(() => expect(video.getAttribute("src")).toContain("mode=" + mode));
    video.currentTime = 0;
    const offset = mode === "direct" ? 0 : 639;
    if (restart === "before metadata") {
      await user.click(within(player).getByRole("button", { name: "从头播放" }));
      fireEvent.loadedMetadata(video);
      fireEvent.playing(video);
    } else {
      fireEvent.loadedMetadata(video);
      expect(video.currentTime).toBe(639 - offset);
    }
    if (restart === "after metadata") await user.click(within(player).getByRole("button", { name: "从头播放" }));
    if (!restart) {
      Object.defineProperty(video, "buffered", {
        configurable: true,
        get: () => ({ length: 1, start: () => 0, end: () => 30 }),
      });
      fireEvent.keyDown(player, { key: "ArrowRight" });
    }
    expect(video.currentTime).toBe(target - offset);
    await close("window");
    await waitFor(() => expect(writes).toHaveLength(restart ? 1 : 2));
    expect(writes.at(-1)).toEqual({ id: "video:dune", position: target, duration: 9300 });
  },
);
