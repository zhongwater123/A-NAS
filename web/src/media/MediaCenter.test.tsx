import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import { deferred } from "../test/deferred";
import { session } from "../test/fixtures";
import { entry, filesHandlers, fileWrites, folder, sharedSpace, space } from "../test/handlers/files";
import { type MediaOptions, mediaHandlers, mediaHome, mediaLibrary, playback } from "../test/handlers/media";
import { transfersHandlers } from "../test/handlers/transfers";
import { apiError, http, pathOf, server } from "../test/server";
import { fixToday, TODAY } from "../test/today";
import { transferStore } from "../transfers/store";
import type { Collection, Episode, FolderListing, Playback, ShowDetail, Title, VideoDetail } from "./api";
import { MediaCenter } from "./MediaCenter";
import { Player, type SubtitleChoice, subtitleFor } from "./Player";

// ago is the time some hours before today's noon.
const ago = (hours: number) => new Date(TODAY.getTime() - hours * 3_600_000).toISOString();

const art = { poster: true, backdrop: true, thumb: true, version: "1" };
const film: Title = {
  id: "video:heat",
  type: "movie",
  libraryId: "library:films",
  title: "盗火线",
  year: 1995,
  addedAt: "2026-10-09T00:00:00Z",
  duration: 10200,
  artwork: art,
  favorite: false,
};
const resuming: Title = {
  ...film,
  id: "video:dune",
  title: "沙丘",
  favorite: true,
  progress: { position: 600, duration: 9300, watched: false, playedAt: ago(2) },
};
const show: Title = {
  ...film,
  id: "show:blossoms",
  type: "show",
  title: "繁花",
  year: 2023,
  duration: undefined,
  episodes: 30,
  watchedEpisodes: 3,
};
const clip: Title = { ...film, id: "video:beach", type: "other", title: "海边", duration: 75 };

const episode = (number: number, overrides: Partial<Episode> = {}): Episode => ({
  id: `video:blossoms-${number}`,
  season: 1,
  episode: number,
  title: `第 ${number} 集`,
  addedAt: "2026-10-08T00:00:00Z",
  artwork: art,
  duration: 2700,
  file: `繁花.S01E0${number}.mkv`,
  ...overrides,
});
const blossoms = (...episodes: Episode[]): ShowDetail => ({
  ...show,
  episodes: episodes.length,
  watchedEpisodes: episodes.filter((item) => item.progress?.watched).length,
  collections: [],
  folder: "繁花 (2023)",
  next: episodes[0],
  seasonList: [{ number: 1, episodes }],
});
const detail = (title: Title, overrides: Partial<VideoDetail> = {}): VideoDetail => ({
  ...title,
  plot: "洛杉矶的警探与大盗。",
  file: { name: "Heat (1995).mkv", folder: "影视/电影", sizeBytes: 8e9, modifiedAt: "2026-10-01T00:00:00Z" },
  probeState: "ready",
  audio: [],
  subtitles: [],
  collections: [],
  ...overrides,
});
const playedEpisode = (number: number, overrides: Partial<VideoDetail> = {}) =>
  detail(
    { ...film, ...episode(number), type: "episode", showId: show.id, showTitle: show.title },
    { nextId: `video:blossoms-${number + 1}`, ...overrides },
  );

const library = mediaLibrary({ counts: { movies: 2, shows: 1, episodes: 30, others: 0, sizeBytes: 0 } });
const kids = mediaLibrary({ id: "library:kids", name: "少儿", kind: "movies" });
const home = mediaHome({
  featured: [resuming, film],
  continue: [resuming, { ...film, ...episode(4), type: "episode", showTitle: "繁花" }],
  recent: [film, show],
  movies: [film, resuming],
  shows: [show],
  others: [clip],
  favorites: [resuming],
  libraries: 1,
});
const weekend: Collection = {
  id: "collection:weekend",
  name: "周末片单",
  automatic: false,
  count: 1,
  updatedAt: "2026-10-08T00:00:00Z",
  covers: [],
};

// writes keeps every change asked of the media center: its method and path, then its body.
// asked keeps the query of every title list.
let writes: unknown[][];
let asked: Array<Record<string, string>>;

const refused = (status: number, code: string) => () => HttpResponse.json(apiError(code), { status });
const unavailable = refused(503, "media_unavailable");

interface Served extends Partial<MediaOptions> {
  // answers replies to a change by its method and path; any other is answered 204.
  answers?: Record<string, () => Response>;
}

// serve answers the media center: its reads from the fixtures above, unless a test gives others.
function serve({ answers = {}, titles, ...options }: Served = {}) {
  server.use(
    http.untyped.all("/api/v1/media/*", async ({ request }) => {
      if (request.method === "GET") return undefined;
      const change = `${request.method} ${decodeURIComponent(pathOf(request)).replace("/api/v1/media/", "")}`;
      const body = await request.text();
      writes.push(body ? [change, JSON.parse(body)] : [change]);
      if (request.headers.get("X-CSRF-Token") !== "csrf") return refused(403, "csrf_failed")();
      return answers[change]?.() ?? new HttpResponse(null, { status: 204 });
    }),
    http.get("/api/v1/media/favorites", ({ response }) => response(200).json({ items: [resuming], total: 1 })),
    ...mediaHandlers({
      libraries: [library],
      home,
      videos: [detail(film), detail(resuming)],
      shows: [blossoms(episode(1), episode(2))],
      playback: (videoId) => playback(`/${videoId}/file`),
      history: [],
      collections: [weekend],
      ...options,
      titles: (query) => {
        asked.push(Object.fromEntries(query));
        if (typeof titles === "function") return titles(query);
        return titles ?? { items: [film, resuming], total: 2, genres: ["剧情", "犯罪"] };
      },
    }),
  );
}
// failsOnce refuses the next read of a path; the one after it is answered.
const failsOnce = (path: string) => server.use(http.untyped.get(`/api/v1/media/${path}`, unavailable, { once: true }));

// press clicks the button of that name.
async function press(name: string | RegExp, inside: HTMLElement = document.body) {
  await userEvent.click(await within(inside).findByRole("button", { name }));
}
const region = (name: string) => screen.findByRole("region", { name });
const dialog = (name: string | RegExp) => screen.findByRole("dialog", { name });
const heading = (name: string | RegExp) => screen.findByRole("heading", { level: 1, name });
// cardOf is a title's card among those added last.
const cardOf = async (name: string) => within(await region("最近添加")).getByRole("article", { name });
const nav = () => screen.getByRole("navigation", { name: "影视中心导航" });
const texts = (role: string, inside: HTMLElement) =>
  within(inside)
    .getAllByRole(role)
    .map((element) => element.textContent);

// open shows the media center and presses a page of its sidebar.
async function open(page = "首页", isAdmin = true) {
  render(<MediaCenter userId="user:admin" isAdmin={isAdmin} />);
  await press(new RegExp(`^${page}`), nav());
}
// choose opens a card's menu and presses one of its entries.
async function choose(card: string, item: string, inside?: HTMLElement) {
  await press(new RegExp(`^${card}的?(更多)?操作$`), inside);
  await userEvent.click(await screen.findByRole("menuitem", { name: item }));
}
// fill replaces a field's text.
async function fill(field: HTMLElement, text: string) {
  await userEvent.clear(field);
  await userEvent.type(field, text);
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
    fail(status: number, code: string) {
      const response = { getStatus: () => status, getBody: () => JSON.stringify({ error: { code, message: code } }) };
      const request = { getMethod: () => "POST" };
      this.options.onError(Object.assign(new Error(code), { originalRequest: request, originalResponse: response }));
    }
  }
  const uploads: FakeUpload[] = [];
  return { FakeUpload, uploads };
});
vi.mock("tus-js-client", () => ({ Upload: tus.FakeUpload }));

fixToday();
beforeEach(() => {
  writes = [];
  asked = [];
  tus.uploads.length = 0;
  setSession(session({ id: "user:admin" }, { csrfToken: "csrf", expiresAt: "2099-01-01T00:00:00Z" }));
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockReturnValue();
  window.localStorage.clear();
  server.use(...transfersHandlers().handlers);
  transferStore.attach("user:admin");
});
afterEach(() => {
  transferStore.reset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the pages", () => {
  it("shows the home rows and leads from each to its page", async () => {
    serve();
    await open();
    const hero = await region("精选");
    expect(within(hero).getByRole("heading")).toHaveTextContent("沙丘");
    expect(hero).toHaveTextContent("剩余 2 小时 25 分");
    await press("下一个", hero);
    expect(within(hero).getByRole("heading")).toHaveTextContent("盗火线");
    expect(texts("article", await region("继续观看"))).toEqual([
      "2:50:00沙丘剩余 2 小时 25 分",
      "45:00繁花下一集 · S1 · E4",
    ]);
    expect(texts("article", await region("最近添加"))).toEqual(["盗火线1995 · 2 小时 50 分", "27繁花2023 · 30 集"]);
    expect(nav()).toHaveTextContent("首页最近播放我的收藏文件夹合集媒体库1分类全部3电影2电视剧1其他");

    for (const [shelf, page] of [
      ["继续观看", "最近播放"],
      ["最近添加", "全部"],
      ["电影", "电影"],
      ["电视剧", "电视剧"],
      ["其他视频", "其他"],
      ["我的收藏", "我的收藏"],
    ]) {
      await press("查看全部", await region(shelf));
      expect(await heading(new RegExp(`^${page}`))).toBeVisible();
      expect(within(nav()).getByRole("button", { current: "page" })).toHaveTextContent(page);
      await press("首页", nav());
    }
  });

  it.each([
    [{}, "还没有媒体库", "新建媒体库", "dialog", "新建媒体库"],
    [{ libraries: 1, scanning: true }, "正在扫描媒体库…", "管理媒体库", "heading", /^媒体库/],
    [{ libraries: 1 }, "媒体库里还没有视频", "上传视频", "dialog", "上传视频"],
  ])("leads on from an empty home %j", async (empty, says, button, role, opens) => {
    serve({ home: mediaHome(empty) });
    server.use(...filesHandlers({ spaces: [sharedSpace] }));
    await open();
    expect(await screen.findByRole("heading", { name: says })).toBeVisible();
    await press(button);
    expect(await screen.findByRole(role, { name: opens })).toBeVisible();
  });

  it.each([
    ["home", "影视首页读取失败"],
    ["libraries", "影视中心暂时不可用"],
  ])("says that the first read of %s failed and reads again on 重试", async (path, says) => {
    serve();
    failsOnce(path);
    await open();
    expect(await screen.findByText(says, { exact: false, selector: "span, h2" })).toBeVisible();
    expect(screen.queryByText(/还没有/)).toBeNull();
    await press("重试");
    expect(await region("精选")).toBeVisible();
    expect(screen.queryByText(says, { exact: false })).toBeNull();
  });

  it("keeps the home rows when a refresh fails", async () => {
    serve();
    await open();
    const card = await cardOf("盗火线");
    failsOnce("home");
    await press("收藏", card);
    expect(await screen.findByRole("alert")).toHaveTextContent("影视首页刷新失败，以下是上次的内容");
    expect(card).toBeVisible();
    await press("重试");
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });

  it.each([
    ["全部", "titles"],
    ["最近播放", "history"],
    ["我的收藏", "favorites"],
    ["文件夹", "folders"],
    ["合集", "collections"],
  ])("says that %s could not be read", async (page, path) => {
    serve();
    failsOnce(path);
    await open(page);
    expect(await screen.findByText("影视中心暂时不可用。")).toBeVisible();
  });

  it.each([
    ["盗火线", "视频不存在"],
    ["繁花", "剧集不存在"],
  ])("goes back from %s when it is gone", async (card, says) => {
    serve({ videos: [], shows: [] });
    await open();
    await press(`打开${card}`, await region("最近添加"));
    expect(await screen.findByRole("heading", { name: says })).toBeVisible();
    await userEvent.click(screen.getAllByRole("button", { name: "返回" })[1]);
    expect(await region("最近添加")).toBeVisible();
  });

  it("lists a category by library, genre and order", async () => {
    serve({ libraries: [library, kids] });
    await open("电影");
    expect(await heading("电影 2")).toBeVisible();
    const query = { category: "movie", sort: "added", limit: "90" };
    await waitFor(() => expect(asked.at(-1)).toEqual(query));

    await press("媒体库：全部媒体库");
    expect(texts("option", screen.getByRole("listbox"))).toEqual(["全部媒体库", "家庭影院", "少儿"]);
    await userEvent.click(screen.getByRole("option", { name: "少儿" }));
    await waitFor(() => expect(asked.at(-1)).toEqual({ ...query, library: "library:kids" }));
    await press("犯罪");
    await waitFor(() => expect(asked.at(-1)).toEqual({ ...query, library: "library:kids", genre: "犯罪" }));

    // The keyboard opens the list at the current choice and moves through it.
    screen.getByRole("button", { name: "排序：最近添加" }).focus();
    await userEvent.keyboard("{ArrowDown}");
    expect(document.activeElement).toHaveTextContent("最近添加");
    await userEvent.keyboard("{ArrowDown}{Enter}");
    expect(await screen.findByRole("button", { name: "排序：名称" })).toHaveFocus();
    await waitFor(() =>
      expect(asked.at(-1)).toEqual({ ...query, library: "library:kids", genre: "犯罪", sort: "name" }),
    );
  });

  it("loads the rest of a long list as it scrolls", async () => {
    let reachEnd = () => {};
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(seen: (entries: Array<{ isIntersecting: boolean }>) => void) {
          reachEnd = () => seen([{ isIntersecting: true }]);
        }
        observe() {}
        disconnect() {}
      },
    );
    serve({
      titles: (query) => ({ items: query.has("offset") ? [clip] : [film, resuming], total: 3, genres: [] }),
    });
    await open("全部");
    expect(await screen.findByRole("article", { name: "沙丘" })).toBeVisible();
    act(() => reachEnd());
    expect(await screen.findByRole("article", { name: "海边" })).toBeVisible();
    expect(screen.getAllByRole("article")).toHaveLength(3);
    expect(asked.at(-1)).toEqual({ category: "all", sort: "added", limit: "90", offset: "2" });
  });

  it("searches every library and comes back when the search is cleared", async () => {
    serve({ titles: (query) => ({ items: query.get("q") === "沙丘" ? [resuming] : [], total: 1, genres: [] }) });
    await open();
    await userEvent.type(screen.getByRole("textbox", { name: "搜索影视" }), "沙丘");
    expect(await heading(/^“沙丘”的搜索结果/)).toBeVisible();
    expect(await screen.findByRole("article", { name: "沙丘" })).toBeVisible();
    expect(asked.at(-1)).toEqual({ category: "all", sort: "name", limit: "90", q: "沙丘" });
    await userEvent.type(screen.getByRole("textbox", { name: "搜索影视" }), "3");
    expect(await screen.findByRole("heading", { name: "没有找到匹配的影片" })).toBeVisible();
    await press("清除搜索");
    expect(await region("精选")).toBeVisible();
  });

  it("lists what was played by day, removes one and clears the list", async () => {
    const seen: Title = {
      ...film,
      ...episode(3, { progress: { position: 0, duration: 2700, watched: true, playedAt: ago(72) } }),
      type: "episode",
      showTitle: "繁花",
    };
    serve({ history: [resuming, seen] });
    await open("最近播放");
    // An episode's card shows the show, so its caption says which episode.
    expect(await region("今天")).toHaveTextContent("沙丘剩余 2 小时 25 分 · 2 小时前");
    expect(await region("3 天前")).toHaveTextContent("繁花S1 · E3 · 已看完 · 3 天前");
    await choose("沙丘", "从记录中移除");
    await waitFor(() => expect(writes).toEqual([["DELETE history/video:dune"]]));
    await press("清空记录");
    await press("清空", await dialog("清空播放记录？"));
    expect(await screen.findByText("已清空播放记录")).toBeVisible();
    expect(writes.slice(1)).toEqual([["DELETE history"]]);
  });

  it("browses the libraries' folders", async () => {
    const root = {
      libraryId: library.id,
      libraryName: library.name,
      entryId: "file:films",
      name: "影视",
      path: "影视",
      videos: 3,
    };
    const inside: Record<string, Partial<FolderListing>> = {
      "": { folders: [{ name: "动作", path: "动作", videos: 2 }] },
      动作: { videos: [clip] },
    };
    serve();
    server.use(
      http.get("/api/v1/media/folders", ({ response }) =>
        response(200).json({ items: [root, { ...root, entryId: "file:old", name: "旧盘", missing: true }] }),
      ),
      http.get("/api/v1/media/folders/{entryId}", ({ params, query, response }) => {
        const path = query.get("path") ?? "";
        if (params.entryId !== root.entryId || !inside[path]) return response(404).json(apiError("not_found"));
        return response(200).json({ root, path, folders: [], videos: [], ...inside[path] });
      }),
    );
    await open("文件夹");
    expect(await screen.findByRole("button", { name: "旧盘 文件夹不存在" })).toBeDisabled();
    await press("影视 家庭影院 · 3 个视频");
    await press("动作 2 个视频");
    expect(await screen.findByRole("article", { name: "海边" })).toBeVisible();
    const path = screen.getByRole("navigation", { name: "文件夹路径" });
    expect(texts("button", path)).toEqual(["全部文件夹", "影视", "动作"]);
    // The folder has gone when it is opened again.
    inside[""] = { folders: [] };
    delete inside.动作;
    await press("动作", path);
    expect(await screen.findByRole("heading", { name: "这个文件夹已经没有视频" })).toBeVisible();
    await press("全部文件夹");
    expect(await heading("文件夹 2")).toBeVisible();
  });

  it("creates, renames, empties and deletes a collection of one's own", async () => {
    const sequel: Collection = { ...weekend, id: "collection:auto", name: "沙丘系列", automatic: true };
    serve({
      collections: [weekend, sequel],
      answers: {
        "POST collections": () => HttpResponse.json({ ...weekend, name: "春节" }, { status: 201 }),
      },
    });
    server.use(
      http.get("/api/v1/media/collections/{collectionId}", ({ params, response }) =>
        response(200).json({ ...(params.collectionId === weekend.id ? weekend : sequel), items: [film] }),
      ),
    );
    await open("合集");
    await press("沙丘系列 1 部 · 自动");
    expect(await screen.findByText(/这个合集来自影片 NFO/)).toBeVisible();
    expect(screen.queryByRole("button", { name: "合集操作" })).toBeNull();
    await press("全部合集");

    await press("新建合集");
    await userEvent.type(within(await dialog("新建合集")).getByRole("textbox", { name: "合集名称" }), "春节{Enter}");
    expect(await screen.findByText("已新建合集“春节”")).toBeVisible();

    await press("周末片单 1 部");
    await choose("盗火线", "从合集移除");
    expect(await screen.findByText("已从“周末片单”移除")).toBeVisible();
    await choose("合集", "重命名");
    await fill(within(await dialog("重命名合集")).getByDisplayValue("周末片单"), "周五片单{Enter}");
    await choose("合集", "删除合集");
    await press("删除合集", await dialog("删除合集“周末片单”？"));
    expect(await screen.findByText("已删除合集")).toBeVisible();
    expect(await heading("合集 2")).toBeVisible();
    expect(writes).toEqual([
      ["POST collections", { name: "春节", items: [] }],
      ["DELETE collections/collection:weekend/items/video:heat"],
      ["PATCH collections/collection:weekend", { name: "周五片单" }],
      ["DELETE collections/collection:weekend"],
    ]);
  });
});

describe("a card", () => {
  it.each([
    ["盗火线", "收藏", ["PUT favorites/video:heat"], "已加入我的收藏"],
    ["沙丘", "取消收藏", ["DELETE favorites/video:dune"], "已取消收藏"],
    ["盗火线", "标记为已看", ["PUT titles/video:heat/watched", { watched: true }], "已标记为已看"],
  ])("changes %s by its menu: %s", async (card, item, change, says) => {
    serve();
    await open();
    await choose(card, item, await region("电影"));
    expect(await screen.findByText(says)).toBeVisible();
    expect(writes).toEqual([change]);
  });

  it("says why a change was refused", async () => {
    serve({ answers: { "PUT favorites/video:heat": refused(404, "not_found") } });
    await open();
    await press("收藏", await cardOf("盗火线"));
    expect(await screen.findByText("内容不存在或已被移除。")).toBeVisible();
  });

  it("gives the keyboard each of its controls, and the menu's entries", async () => {
    serve();
    await open();
    const card = await cardOf("盗火线");
    within(card).getByRole("button", { name: "打开盗火线" }).focus();
    for (const control of ["播放盗火线", "收藏", "盗火线的更多操作"]) {
      await userEvent.tab();
      expect(within(card).getByRole("button", { name: control })).toHaveFocus();
    }
    await userEvent.keyboard("{Enter}");
    expect(await screen.findByRole("menuitem", { name: "播放" })).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}");
    expect(screen.getByRole("menuitem", { name: "查看详情" })).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    expect(within(card).getByRole("button", { name: "盗火线的更多操作" })).toHaveFocus();
    expect(screen.queryByRole("heading", { level: 1, name: "盗火线" })).toBeNull();
  });

  it("adds a title to a collection, or to a new one", async () => {
    serve({
      collections: [weekend, { ...weekend, id: "collection:auto", name: "沙丘系列", automatic: true }],
      answers: {
        "POST collections": () => HttpResponse.json({ ...weekend, name: "春节" }, { status: 201 }),
      },
    });
    await open();
    const recent = await region("最近添加");
    await choose("盗火线", "加入合集…", recent);
    const picker = await dialog("加入合集");
    await press("周末片单 1 部", picker);
    expect(await screen.findByText("已加入“周末片单”")).toBeVisible();
    await choose("繁花", "加入合集…", recent);
    await userEvent.type(await screen.findByRole("textbox", { name: "新合集名称" }), "春节");
    expect(await screen.findByRole("button", { name: /^周末片单/ })).toBeVisible();
    // The NAS fills the collections of NFO files itself.
    expect(screen.queryByRole("button", { name: /沙丘系列/ })).toBeNull();
    await press("新建并加入");
    expect(await screen.findByText("已新建合集“春节”")).toBeVisible();
    expect(writes).toEqual([
      ["POST collections/collection:weekend/items", { items: ["video:heat"] }],
      ["POST collections", { name: "春节", items: ["show:blossoms"] }],
    ]);
  });
});

describe("a title's page", () => {
  it("shows a film's facts and how far it was watched", async () => {
    const dune = detail(resuming, {
      media: { container: "MKV", videoCodec: "H.264", audioCodec: "AC3", width: 1920, height: 1080 },
      audio: [
        { index: 0, label: "英语", codec: "AC3" },
        { index: 1, label: "国语", codec: "AAC" },
      ],
      subtitles: [{ id: "x0", label: "简体中文", external: true }],
      collections: [weekend],
      probeState: "failed",
    });
    serve({ videos: [dune] });
    await open();
    await press("详情", await region("精选"));
    expect(await heading("沙丘")).toBeVisible();
    for (const text of ["洛杉矶的警探与大盗。", "看到 10:00 · 剩余 2 小时 25 分", "合集：周末片单"])
      expect(screen.getByText(text)).toBeVisible();
    const facts = await region("文件信息");
    expect(texts("definition", facts)).toEqual([
      "Heat (1995).mkv",
      "影视/电影",
      "7.5 GiB",
      "MKV · H.264 · AC3 · 1920×1080",
      "英语、国语",
      "简体中文",
      "无法读取这个视频的信息，可以尝试直接播放",
    ]);
    await press("取消收藏");
    await press("标记为已看");
    await waitFor(() =>
      expect(writes).toEqual([["DELETE favorites/video:dune"], ["PUT titles/video:dune/watched", { watched: true }]]),
    );
    // The mouse's back button steps back inside the media center.
    fireEvent.mouseUp(facts, { button: 3 });
    expect(await region("精选")).toBeVisible();
  });

  it("plays an episode pressed anywhere on its row, its title after a moment", async () => {
    const played: string[] = [];
    const seen = { position: 0, duration: 2700, watched: true };
    serve({
      shows: [
        {
          ...blossoms(episode(1, { progress: seen }), episode(2)),
          next: episode(2),
          seasonList: [
            { number: 1, episodes: [episode(1, { progress: seen }), episode(2, { title: "和平饭店" })] },
            { number: 0, episodes: [episode(9, { season: 0, title: "花絮" })] },
          ],
        },
      ],
      videos: () => playedEpisode(1),
      playback: (videoId) => {
        played.push(videoId);
        return playback("/file");
      },
    });
    await open();
    await press("打开繁花", await region("最近添加"));
    const seasons = await region("剧集");
    expect(texts("listitem", seasons)).toEqual(["第 1 集45 分钟 · 已看完", "2和平饭店45 分钟"]);
    await userEvent.click(within(seasons).getByText("45 分钟"));
    fireEvent.keyDown(await dialog("播放 繁花"), { key: "Escape" });
    await userEvent.click(within(seasons).getByText("第 1 集"));
    fireEvent.keyDown(await dialog("播放 繁花"), { key: "Escape" });
    await press("播放 S1 · E2");
    fireEvent.keyDown(await dialog("播放 繁花"), { key: "Escape" });
    // A card plays the show's next episode too.
    await press("返回");
    await press("播放繁花", await region("最近添加"));
    fireEvent.keyDown(await dialog("播放 繁花"), { key: "Escape" });
    expect(played).toEqual(["video:blossoms-2", "video:blossoms-1", "video:blossoms-2", "video:blossoms-2"]);

    await press("打开繁花", await region("最近添加"));
    await userEvent.click(await screen.findByRole("tab", { name: "特别篇 1" }));
    const extra = screen.getByRole("listitem");
    expect(extra).toHaveTextContent("花絮");
    await press("标记为已看", extra);
    await waitFor(() => expect(writes).toEqual([["PUT titles/video:blossoms-9/watched", { watched: true }]]));
  });

  const seen = { position: 0, duration: 2700, watched: true };
  const half = { position: 900, duration: 2700, watched: false };
  it.each([
    {
      episodes: [half, undefined, undefined],
      watched: true,
      asks: "共 3 集，1 集看到一半。标记后 3 集都算已看，现在的观看进度不能恢复。",
    },
    {
      episodes: [seen, half, undefined],
      watched: true,
      asks: "共 3 集，已看 1 集，1 集看到一半。标记后 3 集都算已看，现在的观看进度不能恢复。",
    },
    { episodes: [seen, seen, seen], watched: false, asks: "3 集的已看记录会清除，不能恢复。" },
    { episodes: [undefined, undefined, undefined], watched: true, asks: "" },
  ])("asks before marking a whole show forgets its record: “$asks”", async ({ episodes, watched, asks }) => {
    serve({ shows: [blossoms(...episodes.map((progress, index) => episode(index + 1, { progress })))] });
    await open();
    await press("打开繁花", await region("最近添加"));
    const all = `全部标记为${watched ? "已看" : "未看"}`;
    await press(all);
    if (asks) {
      const question = await dialog(`把“繁花”${all}？`);
      expect(within(question).getByText(asks)).toBeVisible();
      await press("取消", question);
      expect(writes).toEqual([]);
      await press(all);
      await press(all, await dialog(`把“繁花”${all}？`));
    }
    expect(await screen.findByText(watched ? "已标记为已看" : "已标记为未看")).toBeVisible();
    expect(writes).toEqual([["PUT titles/show:blossoms/watched", { watched }]]);
  });
});

describe("renaming", () => {
  // renamed answers a film's rename with its new file name.
  const renamed = (name: string) => () => HttpResponse.json(detail(film, { file: { ...detail(film).file, name } }));
  const change = "PATCH videos/video:heat";

  it.each([
    {
      card: "盗火线",
      what: "重命名片源",
      field: "新文件名",
      old: "Heat (1995)",
      taken: "name_conflict",
      says: "这个文件夹里已经有同名的文件。",
      write: [change, { fileName: "新名 (1995).mkv" }],
      done: "已重命名为“新名 (1995).mkv”，正在重新识别片名",
    },
    {
      card: "繁花",
      what: "重命名剧集",
      field: "新名称",
      old: "繁花 (2023)",
      taken: "show_title_taken",
      says: "媒体库里已有同名的剧。",
      write: ["PATCH shows/show:blossoms", { name: "新名 (1995)" }],
      done: "已重命名为“新名 (1995)”，正在重新整理剧集",
    },
  ])("renames $card once the name is free", async ({ card, what, field, old, taken, says, write, done }) => {
    let answer: () => Response = refused(409, taken);
    serve({ answers: { [String(write[0])]: () => answer() } });
    await open();
    await choose(card, `${what}…`, await region("最近添加"));
    const form = await dialog(what);
    const name = await within(form).findByRole("textbox", { name: field });
    expect(name).toHaveValue(old);
    await fill(name, "../新名");
    expect(within(form).getByText("名称不能包含 / 或 \\，也不能以 . 开头。")).toBeVisible();
    expect(within(form).getByRole("button", { name: "重命名" })).toBeDisabled();
    await fill(name, "新名 (1995){Enter}");
    expect(await within(form).findByText(says)).toBeVisible();
    answer = renamed("新名 (1995).mkv");
    await press("重命名", form);
    expect(await screen.findByText(done)).toBeVisible();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(writes).toEqual([write, write]);
  });

  it("renames a film in place with a double-click on its title", async () => {
    serve({ answers: { [change]: renamed("盗火线 (1995).mkv") } });
    await open();
    await press("打开盗火线", await region("最近添加"));
    const title = await heading("盗火线");
    const edit = async () => {
      await userEvent.dblClick(title);
      return within(title).getByRole("textbox", { name: "重命名片源" });
    };
    // The title turns into the file name, without its extension.
    let name = await edit();
    expect(name).toHaveValue("Heat (1995)");
    expect(within(title).getByText(".mkv")).toBeVisible();
    await userEvent.type(name, "2{Escape}");
    expect(within(title).queryByRole("textbox")).toBeNull();
    name = await edit();
    await fill(name, "盗/火线{Enter}");
    expect(await within(title).findByRole("alert")).toHaveTextContent("名称不能包含 / 或 \\，也不能以 . 开头");
    await fill(name, "盗火线");
    // Keys that pick or confirm a pinyin candidate neither save nor cancel.
    fireEvent.keyDown(name, { key: "Enter", keyCode: 229 });
    fireEvent.keyDown(name, { key: "Escape", isComposing: true });
    expect(writes).toEqual([]);
    await userEvent.type(name, " (1995){Enter}");
    expect(await screen.findByText("已重命名为“盗火线 (1995).mkv”，正在重新识别片名")).toBeVisible();
    expect(within(title).queryByRole("textbox")).toBeNull();
    expect(writes).toEqual([[change, { fileName: "盗火线 (1995).mkv" }]]);
  });

  it("renames a show and an episode in place, saving when the field is left", async () => {
    serve({
      answers: {
        "PATCH shows/show:blossoms": () => HttpResponse.json(blossoms(episode(1), episode(2))),
        "PATCH videos/video:blossoms-1": renamed("第一集.mkv"),
      },
    });
    await open();
    await press("打开繁花", await region("最近添加"));
    const title = await heading("繁花");
    await userEvent.dblClick(title);
    const name = within(title).getByRole("textbox", { name: "重命名剧集" });
    // A show's name is its folder's, year and all.
    expect(name).toHaveValue("繁花 (2023)");
    await fill(name, "Blossoms (2023){Enter}");
    expect(await screen.findByText("已重命名为“Blossoms (2023)”，正在重新整理剧集")).toBeVisible();

    const row = screen.getAllByRole("listitem")[0];
    await userEvent.dblClick(within(row).getByText("第 1 集"));
    const file = within(row).getByRole("textbox", { name: "重命名片源" });
    expect(file).toHaveValue("繁花.S01E01");
    await fill(file, "第一集");
    fireEvent.blur(file);
    expect(await screen.findByText("已重命名为“第一集.mkv”，正在重新识别片名")).toBeVisible();
    expect(writes).toEqual([
      ["PATCH shows/show:blossoms", { name: "Blossoms (2023)" }],
      ["PATCH videos/video:blossoms-1", { fileName: "第一集.mkv" }],
    ]);
    // The first press of the double-click does not play the episode, nor a moment later.
    await act(async () => new Promise((resolve) => setTimeout(resolve, 300)));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("libraries", () => {
  const mine = space("space:mine", { kind: "private", name: "admin", ownerUserId: "user:admin" });
  const entries = [mine, sharedSpace].flatMap(({ id: spaceId }) => [
    folder("影视", { id: `${spaceId}:media`, spaceId }),
    folder("电影", { id: `${spaceId}:movies`, spaceId, parentId: `${spaceId}:media` }),
    entry("notes.txt", { spaceId }),
  ]);

  it.each([
    { isAdmin: true, name: "", kind: "", input: { name: "电影", kind: "mixed", spaceId: "space:shared" } },
    { isAdmin: true, name: "周末", kind: "电影", input: { name: "周末", kind: "movies", spaceId: "space:shared" } },
    // Only an administrator makes libraries for everyone.
    { isAdmin: false, name: "", kind: "其他", input: { name: "电影", kind: "other", spaceId: "space:mine" } },
  ])("creates $input from the folders picked", async ({ isAdmin, name, kind, input }) => {
    serve({ libraries: [], answers: { "POST libraries": () => HttpResponse.json(library, { status: 201 }) } });
    server.use(...filesHandlers({ spaces: [mine, sharedSpace], entries }));
    await open("媒体库", isAdmin);
    await userEvent.click((await screen.findAllByRole("button", { name: "新建媒体库" }))[0]);
    const form = await dialog("新建媒体库");
    expect(within(form).getByRole("radio", { checked: true })).toHaveTextContent("混合");
    if (name) await userEvent.type(within(form).getByRole("textbox"), name);
    if (kind) await userEvent.click(within(form).getByRole("radio", { name: new RegExp(`^${kind}`) }));
    await press("下一步", form);

    // Pressing a folder picks it; its arrow goes inside.
    await press("选择影视", form);
    expect(within(form).queryByText("notes.txt")).toBeNull();
    await press("打开影视", form);
    await press("取消选择影视", form);
    await press("选择电影", form);
    expect(within(form).getByLabelText("已选择的文件夹")).toHaveTextContent("影视/电影");
    await press("创建并扫描", form);
    expect(await screen.findByText("已创建“家庭影院”，正在扫描")).toBeVisible();
    expect(writes).toEqual([["POST libraries", { ...input, folderIds: [`${input.spaceId}:movies`] }]]);
  });

  it("edits a library, keeping its type, once its folders are free", async () => {
    let answer: () => Response = refused(409, "folders_overlap");
    serve({ libraries: [kids], answers: { "PATCH libraries/library:kids": () => answer() } });
    server.use(...filesHandlers({ spaces: [mine, sharedSpace], entries }));
    await open("媒体库");
    await choose("少儿", "编辑");
    const form = await dialog("编辑媒体库");
    expect(within(form).getByRole("radio", { checked: true })).toHaveTextContent("电影");
    await fill(within(form).getByRole("textbox"), "动画");
    await press("下一步", form);
    await press("选择影视", form);
    await press("保存并重新扫描", form);
    expect(await within(form).findByRole("alert")).toHaveTextContent("所选文件夹已属于另一个媒体库。");
    answer = () => HttpResponse.json({ ...kids, name: "动画" });
    await press("保存并重新扫描", form);
    expect(await screen.findByText("已保存“动画”，正在重新扫描")).toBeVisible();
    const input = { name: "动画", kind: "movies", folderIds: ["file:films", "space:shared:media"] };
    expect(writes).toEqual(Array(2).fill(["PATCH libraries/library:kids", input]));
  });

  it("says what each library holds and how its scan stands", async () => {
    const state = (name: string, overrides: Parameters<typeof mediaLibrary>[0]) =>
      mediaLibrary({ id: `library:${name}`, name, ...overrides });
    serve({
      libraries: [
        { ...library, scan: { state: "idle", pending: 0, scannedAt: ago(3) } },
        state("二", { scan: { state: "scanning", pending: 0 }, kind: "shows", spaceKind: "private" }),
        state("三", { scan: { state: "processing", pending: 4 } }),
        state("四", { scan: { state: "idle", pending: 0, error: "媒体文件暂时无法读取" } }),
        state("五", { folders: [{ entryId: "file:old", name: "旧盘", path: "旧盘", missing: true }] }),
        state("六", { scan: { state: "idle", pending: 0 }, canManage: false }),
      ],
    });
    await open("媒体库");
    await screen.findByText("家庭影院");
    expect(texts("article", document.body)).toEqual([
      "家庭影院混合共享2 部电影 · 1 部剧 · 30 集影视3 小时前扫描",
      "二电视剧个人还没有视频影视正在扫描文件夹…",
      "三混合共享还没有视频影视正在读取视频信息，还剩 4 个",
      "四混合共享还没有视频影视媒体文件暂时无法读取",
      "五混合共享还没有视频旧盘有文件夹不存在",
      "六混合共享还没有视频影视等待扫描",
    ]);
    expect(within(nav()).getByRole("status")).toHaveTextContent("正在扫描 二还有 4 个视频待读取时长与画面");
    // Only who manages a library may scan, edit or delete it.
    await press("六的操作");
    expect(texts("menuitem", await screen.findByRole("menu", { name: "六的操作" }))).toEqual(["上传到此媒体库"]);
  });

  it("rescans a library, or all of them, and shows that they are being scanned", async () => {
    let scanned = false;
    const scanning = () => {
      scanned = true;
      return HttpResponse.json({ ...library, scan: { state: "scanning", pending: 0 } }, { status: 202 });
    };
    serve({
      libraries: () => [scanned ? { ...library, scan: { state: "scanning", pending: 0 } } : library, kids],
      answers: { "POST libraries/library:films/scan": scanning, "POST libraries/library:kids/scan": scanning },
    });
    await open("媒体库");
    await choose("家庭影院", "重新扫描");
    expect(await screen.findByText("正在重新扫描“家庭影院”")).toBeVisible();
    expect(screen.getByText("正在扫描文件夹…")).toBeVisible();
    await press("全部重新扫描");
    expect(await screen.findByText("已开始重新扫描全部媒体库")).toBeVisible();
    expect(writes).toEqual([
      ["POST libraries/library:films/scan"],
      ["POST libraries/library:films/scan"],
      ["POST libraries/library:kids/scan"],
    ]);
  });

  it("shows what a scan found within seconds of its end", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let state = mediaLibrary({ scan: { state: "scanning", pending: 0 } });
    const rows = { ...home, recent: [show] };
    serve({ libraries: () => [state], home: rows });
    await open();
    expect(texts("article", await region("最近添加"))).toHaveLength(1);
    state = library;
    rows.recent = [film, show];
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    expect(await within(await region("最近添加")).findByRole("article", { name: "盗火线" })).toBeVisible();
  });

  it("deletes a library only when told so twice", async () => {
    serve();
    await open("媒体库");
    await choose("家庭影院", "删除媒体库");
    const question = await dialog("删除媒体库“家庭影院”？");
    expect(question).toHaveTextContent("文件夹中的视频文件不会被删除");
    await press("取消", question);
    expect(writes).toEqual([]);
    await choose("家庭影院", "删除媒体库");
    await press("删除媒体库", await dialog("删除媒体库“家庭影院”？"));
    expect(await screen.findByText("已删除媒体库“家庭影院”")).toBeVisible();
    expect(writes).toEqual([["DELETE libraries/library:films"]]);
  });
});

describe("uploads", () => {
  const movies = mediaLibrary({
    id: "library:movies",
    name: "电影收藏",
    kind: "movies",
    folders: [{ entryId: "file:movies", name: "电影", path: "电影" }],
  });
  const shows = mediaLibrary({ id: "library:shows", name: "追剧", kind: "shows" });
  const clipFile = (name: string) => new File(["video"], name);
  // pick chooses files in the upload window, by its 选择文件 or 选择文件夹.
  const pick = (files: File[], by = "选择要上传的文件") =>
    fireEvent.change(screen.getByLabelText(by), { target: { files } });
  const sent = () => tus.uploads.map((upload) => upload.options.metadata);
  const list = () => texts("listitem", screen.getByRole("list", { name: "上传列表" }));
  // dropped is a drag of files, of which the browser cannot read "unreadable".
  const dropped = (...files: Array<File | Promise<File> | "unreadable">) => ({
    types: ["Files"],
    files: [],
    items: files.map((file) => ({
      kind: "file",
      webkitGetAsEntry: () => ({
        isFile: true,
        file: (done: (file: File) => void, fail: (error: unknown) => void) =>
          file === "unreadable"
            ? fail(new DOMException("synthetic", "NotReadableError"))
            : void Promise.resolve(file).then(done),
      }),
    })),
  });
  // drop lets the files go over the page; the browser must not open them itself.
  async function drop(dataTransfer: ReturnType<typeof dropped>) {
    const page = screen.getByRole("main");
    expect(fireEvent.dragOver(page, { dataTransfer })).toBe(false);
    fireEvent.dragEnter(page, { dataTransfer });
    expect(fireEvent.drop(await screen.findByText(/^松开即可上传/), { dataTransfer })).toBe(false);
  }

  it("uploads films from the movies page into a library that holds them", async () => {
    serve({ libraries: [library, movies, shows] });
    await open("电影");
    await press("上传");
    const form = await dialog("上传视频");
    expect(texts("radio", form)).toEqual(["家庭影院混合 · 共享", "电影收藏电影 · 共享"]);
    expect(form).toHaveTextContent("混合媒体库按文件名区分类型：片名 (年份).mkv 会识别为电影");
    await userEvent.click(within(form).getByRole("radio", { name: /^电影收藏/ }));
    expect(form).toHaveTextContent("电影按 片名 (年份).mkv 命名识别最准");
    pick([clipFile("Heat (1995).mkv"), clipFile("Heat (1995).zh.srt"), clipFile("readme.txt")]);
    expect(within(form).getByText("不是视频、字幕、NFO 或海报，已跳过")).toBeVisible();
    await press("上传 2 个文件", form);
    // The whole batch is queued at once in the transfer center.
    expect(transferStore.getSnapshot().uploads.map((upload) => [upload.name, upload.target.label])).toEqual([
      ["Heat (1995).mkv", "影视中心 · 电影收藏"],
      ["Heat (1995).zh.srt", "影视中心 · 电影收藏"],
    ]);
    const target = { spaceId: "space:shared", parentId: "file:movies" };
    expect(sent()).toEqual([
      expect.objectContaining({ ...target, filename: "Heat (1995).mkv" }),
      expect.objectContaining({ ...target, filename: "Heat (1995).zh.srt" }),
    ]);
    act(() => tus.uploads.forEach((upload) => upload.options.onSuccess()));
    expect(await within(form).findByText("已上传 2 个")).toBeVisible();
    await press("完成", form);
    // The next upload starts clean, at the library used last.
    await press("上传");
    expect(within(await dialog("上传视频")).getByRole("radio", { checked: true })).toHaveTextContent("电影收藏");
    expect(screen.queryByRole("list", { name: "上传列表" })).toBeNull();
  });

  it("uploads a show with its folders and leaves files that already exist", async () => {
    serve();
    await open("电视剧");
    await press("上传");
    const inside = (path: string) =>
      Object.defineProperty(clipFile(path.split("/").at(-1)!), "webkitRelativePath", { value: path });
    pick(
      [inside("三体/Season 1/三体 S01E01.mp4"), inside("三体/poster.jpg"), inside("三体/.DS_Store")],
      "选择要上传的文件夹",
    );
    expect(list()).toEqual(["三体 S01E01.mp4待上传三体/Season 1 · 5 B", "poster.jpg待上传三体 · 5 B"]);
    await press("上传 2 个文件");
    // The NAS creates the folders; the page asks for none itself, which would fail the test.
    expect(sent().map(({ parentId, relativePath, filename }) => [parentId, relativePath, filename])).toEqual([
      ["file:films", "三体/Season 1", "三体 S01E01.mp4"],
      ["file:films", "三体", "poster.jpg"],
    ]);
    act(() => {
      tus.uploads[1].fail(409, "name_conflict");
      tus.uploads[0].options.onSuccess();
    });
    expect(await screen.findByText("同名文件已存在，未覆盖")).toBeVisible();
    expect(screen.getByText("已上传 1 个，1 个已存在")).toBeVisible();
  });

  it("uploads into a folder made for it", async () => {
    serve();
    const { directories, handlers } = fileWrites();
    const entries = [folder("动作", { id: "file:action", parentId: "file:films" })];
    server.use(...handlers, ...filesHandlers({ entries }));
    await open("媒体库");
    await choose("家庭影院", "上传到此媒体库");
    await press("选择子文件夹");
    await press("动作");
    await press("新建文件夹");
    await userEvent.type(screen.getByRole("textbox", { name: "新文件夹名称" }), "九十年代{Enter}");
    expect(await screen.findByRole("button", { name: "九十年代" })).toBeVisible();
    expect(directories).toEqual([{ spaceId: "space:shared", parentId: "file:action", name: "九十年代" }]);
    pick([clipFile("Heat (1995).mkv")]);
    await press("上传 1 个文件");
    expect(sent()[0].parentId).toBe(folder("九十年代").id);
    expect(transferStore.getSnapshot().uploads[0].target.label).toBe("影视中心 · 家庭影院 / 动作 / 九十年代");
  });

  it("goes on after its window closes and says how it ended", async () => {
    serve();
    await open("全部");
    await press("上传");
    pick([clipFile("Up (2009).mp4"), clipFile("Coco (2017).mp4"), clipFile("Soul (2020).mp4")]);
    await press("上传 3 个文件");
    await press("取消上传Soul (2020).mp4");
    act(() => tus.uploads[0].options.onProgress(1, 5));
    expect(await screen.findByText("20%")).toBeVisible();
    expect(list()).toEqual(["Up (2009).mp420%5 B", "Coco (2017).mp40%5 B", "Soul (2020).mp4已取消5 B"]);
    await press("在后台上传");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("button", { name: "正在上传，已完成 10%，查看上传列表" })).toHaveTextContent("上传中 1/2");
    act(() => {
      tus.uploads[0].options.onSuccess();
      tus.uploads[1].fail(403, "forbidden");
    });
    expect(await screen.findByText("1 个文件上传失败")).toBeVisible();
    await press("查看");
    expect(await screen.findByText("没有权限上传到这个文件夹")).toBeVisible();
    await press("重试Coco (2017).mp4");
    await waitFor(() => expect(tus.uploads).toHaveLength(4));
    expect(sent()[3].filename).toBe("Coco (2017).mp4");
    act(() => tus.uploads[3].options.onSuccess());
    expect(await screen.findByText("已上传 2 个，1 个已取消")).toBeVisible();
  });

  it("takes files dropped on a page into one upload, with those still being read", async () => {
    serve();
    await open();
    await region("精选");
    const slow = deferred<File>();
    await drop(dropped(slow.promise));
    await drop(dropped(clipFile("Up (2009).mp4")));
    const form = await dialog("上传视频");
    expect(await within(form).findByText("Up (2009).mp4")).toBeVisible();
    // The window has the keyboard, so Escape closes it.
    expect(form).toHaveFocus();
    slow.resolve(clipFile("Coco (2017).mp4"));
    await press("上传 2 个文件", form);
    fireEvent.keyDown(form, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    act(() => tus.uploads.forEach((upload) => upload.options.onSuccess()));
    expect(await screen.findByText("已上传 2 个文件，新视频稍后出现在影视中心")).toBeVisible();
    expect(screen.queryByRole("button", { name: /查看上传列表/ })).toBeNull();
  });

  it("offers a library first when a file is dropped before there is one", async () => {
    serve({ libraries: [], home: mediaHome() });
    server.use(...filesHandlers({ spaces: [sharedSpace] }));
    await open();
    await screen.findByRole("heading", { name: "还没有媒体库" });
    await drop(dropped(clipFile("Up (2009).mp4")));
    await press("新建媒体库", await dialog("上传视频"));
    expect(await dialog("新建媒体库")).toBeVisible();
  });

  it("takes nothing of a drop on a page that cannot be read whole", async () => {
    serve();
    await open();
    await region("精选");
    await drop(dropped(clipFile("Up (2009).mp4"), "unreadable"));
    expect(await screen.findByText("无法读取拖入的文件")).toBeVisible();
    expect(screen.queryByRole("dialog")).toBeNull();
    await press("打开上传");
    expect(within(await dialog("上传视频")).queryByRole("list", { name: "上传列表" })).toBeNull();
  });

  it("offers the libraries of the page dropped on, not of an earlier drop that could not be read", async () => {
    serve({ libraries: [library, movies, shows] });
    await open("电影");
    await drop(dropped("unreadable"));
    await screen.findByText("无法读取拖入的文件");
    await press(/^电视剧/, nav());
    await drop(dropped(clipFile("三体 S01E01.mp4")));
    expect(texts("radio", await dialog("上传视频"))).toEqual(["家庭影院混合 · 共享", "追剧电视剧 · 共享"]);
  });

  it("keeps the chosen files and library when a drop on the window cannot be read", async () => {
    serve({ libraries: [library, movies] });
    await open("全部");
    await press("上传");
    const form = await dialog("上传视频");
    await userEvent.click(within(form).getByRole("radio", { name: /^电影收藏/ }));
    pick([clipFile("Up (2009).mp4")]);
    fireEvent.drop(form, { dataTransfer: dropped(clipFile("Coco (2017).mp4"), "unreadable") });
    expect(await within(form).findByRole("alert")).toHaveTextContent(
      "无法读取拖入的文件，请用“选择文件”或“选择文件夹”重选。",
    );
    pick([clipFile("Coco (2017).mp4")]);
    expect(within(form).queryByRole("alert")).toBeNull();
    await press("上传 2 个文件", form);
    expect(sent().map(({ filename, parentId }) => [filename, parentId])).toEqual([
      ["Up (2009).mp4", "file:movies"],
      ["Coco (2017).mp4", "file:movies"],
    ]);
  });
});

describe("the player", () => {
  const stream = "/video:dune/stream?mode=remux";
  const qualities: Playback["qualities"] = ["original", "720p", "480p"];
  // remuxed is what the NAS answers when it repackages 沙丘 while it plays; its streams start at &start=.
  const remuxed = playback(stream, { mode: "remux", duration: 9300, reason: "浏览器无法播放 AC3 音频", qualities });
  const saved = (position: number, videoId = "video:dune", duration = 9300) => [
    `PUT videos/${videoId}/progress`,
    { position, duration },
  ];

  // watch plays a video in a player of its own. next shows another video in it, close closes it.
  async function watch(videoId: string) {
    const onClose = vi.fn();
    const onNavigate = vi.fn();
    const shown = (id: string) => (
      <Player request={{ videoId: id }} onClose={onClose} onNavigate={onNavigate} onSaved={() => undefined} />
    );
    const view = render(shown(videoId));
    const player = await screen.findByRole("dialog");
    const video = player.querySelector("video")!;
    await waitFor(() => expect(video).toHaveAttribute("src"));
    return { player, video, onClose, onNavigate, next: (id: string) => view.rerender(shown(id)), close: view.unmount };
  }
  // runs starts the element's playback of its source at a time of its own clock; jsdom plays nothing itself.
  function runs(video: HTMLVideoElement, at: number, paused = false) {
    Object.defineProperty(video, "paused", { configurable: true, value: paused });
    Object.defineProperty(video, "currentSrc", { configurable: true, value: video.src });
    video.currentTime = at;
    fireEvent.playing(video);
  }
  const key = (player: HTMLElement, name: string) => fireEvent.keyDown(player, { key: name });
  // setting picks one entry of the settings menu.
  async function setting(menu: RegExp, entry: RegExp) {
    await press("播放设置");
    await userEvent.click(screen.getByRole("menuitem", { name: menu }));
    await userEvent.click(screen.getByRole("menuitemradio", { name: entry }));
  }

  it("resumes a converted stream from home and restarts it only for what it has not sent", async () => {
    // jsdom loads no subtitles; this is the track of a file it has read.
    const cues = [{ startTime: 612, endTime: 620, text: "<i>香料</i>" }];
    const track = { mode: "disabled", cues };
    Object.defineProperties(HTMLTrackElement.prototype, {
      track: { configurable: true, get: () => track },
      readyState: { configurable: true, get: () => 2 },
    });
    const subtitles = [{ id: "x0", label: "简体中文", language: "zh-Hans", external: true }];
    serve({ videos: [detail(resuming, { subtitles })], playback: () => remuxed });
    await open();
    await press("继续播放", await region("精选"));
    const player = await dialog("播放 沙丘");
    const video = player.querySelector("video")!;
    await waitFor(() => expect(video).toHaveAttribute("src", `${stream}&start=600.000`));
    expect(within(player).getByText("转换封装")).toBeVisible();
    expect(within(player).getByText(/^已从 10:00 继续播放/)).toBeVisible();
    expect(player.querySelector("track")).toHaveAttribute("src", "/api/v1/media/videos/video%3Adune/subtitles/x0");

    // The stream, started at 10:00, has sent its first 30 seconds: a skip within them plays at once.
    Object.defineProperty(video, "buffered", { value: { length: 1, start: () => 0, end: () => 30 } });
    key(player, "ArrowRight");
    expect(video.currentTime).toBe(10);
    fireEvent.timeUpdate(video);
    expect(within(player).queryByText("香料")).toBeNull();
    video.currentTime = 15;
    fireEvent.timeUpdate(video);
    expect(within(player).getByText("香料")).toBeVisible();
    // Quick skips past them restart the stream once, where they end.
    const sources: string[] = [];
    new MutationObserver(() => sources.push(video.getAttribute("src")!)).observe(video, { attributeFilter: ["src"] });
    for (let skips = 0; skips < 3; skips++) key(player, "ArrowRight");
    expect(within(player).getByText("跳转到 10:45")).toBeVisible();
    await waitFor(() => expect(sources).toEqual([`${stream}&start=645.000`]));

    key(player, "Escape");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("saves how far it played every ten seconds, on a pause and on closing", async () => {
    serve({ playback: () => remuxed });
    const { video, close } = await watch(resuming.id);
    runs(video, 32);
    fireEvent.timeUpdate(video);
    await waitFor(() => expect(writes).toEqual([saved(632)]));
    video.currentTime = 35;
    fireEvent.timeUpdate(video);
    vi.setSystemTime(TODAY.getTime() + 10_000);
    video.currentTime = 42;
    fireEvent.timeUpdate(video);
    await waitFor(() => expect(writes).toEqual([saved(632), saved(642)]));
    video.currentTime = 44;
    fireEvent.pause(video);
    video.currentTime = 46;
    close();
    await waitFor(() => expect(writes).toEqual([632, 642, 644, 646].map((position) => saved(position))));
  });

  it("starts a file over when told so before it has loaded", async () => {
    serve({ playback: () => playback("/file") });
    const { video } = await watch(resuming.id);
    await press("从头播放");
    fireEvent.loadedMetadata(video);
    expect(video.currentTime).toBe(0);
  });

  // startsOver plays the video from a time of its own clock, then from the beginning.
  const startsOver = (at: number) => async (video: HTMLVideoElement) => {
    runs(video, at);
    await press("从头播放");
  };
  it.each([
    { after: "it never played", watched: () => {}, positions: [] },
    { after: "从头播放", watched: startsOver(640), positions: [0] },
    // Its new stream has not played yet.
    { after: "从头播放 of a converted one", decision: remuxed, watched: startsOver(40), positions: [0] },
    {
      after: "the end",
      watched: (video: HTMLVideoElement) => {
        runs(video, 9300);
        fireEvent.ended(video);
      },
      positions: [9300],
    },
  ])("saves $positions when a video closes after $after", async ({ decision, watched, positions }) => {
    serve({ playback: () => decision ?? playback("/file", { duration: 9300 }) });
    const { video, close } = await watch(resuming.id);
    fireEvent.loadedMetadata(video);
    expect(video.currentTime).toBe(decision ? 0 : 600);
    await watched(video);
    close();
    await waitFor(() => expect(writes).toEqual(positions.map((position) => saved(position))));
  });

  it.each([
    { plays: true, position: 641 },
    // The new stream has not played yet: the old one's last position counts.
    { plays: false, position: 640 },
  ])("saves $position after another quality (played: $plays)", async ({ plays, position }) => {
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    serve();
    server.use(
      http.get("/api/v1/media/videos/{videoId}/playback", async ({ query, response }) => {
        if (query.get("quality") === "original") return response(200).json(remuxed);
        await held;
        return response(200).json(
          playback("/720p?", { mode: "transcode", duration: 9300, quality: "720p", qualities }),
        );
      }),
    );
    const { player, video, close } = await watch(resuming.id);
    runs(video, 37);
    await setting(/^画质/, /^720p/);
    // The old stream plays on while the NAS decides.
    video.currentTime = 40;
    release();
    await waitFor(() => expect(video).toHaveAttribute("src", "/720p?&start=637.000"));
    expect(within(player).getByText("实时转码 · 720p")).toBeVisible();
    if (plays) runs(video, 4);
    else fireEvent.playing(video); // Of the old stream, which the element has not let go of.
    close();
    await waitFor(() => expect(writes).toEqual([saved(position)]));
  });

  it("keeps to the next episode when a setting of the last one is answered late", async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const answered = vi.fn();
    serve({ videos: [playedEpisode(1), playedEpisode(2)] });
    server.use(
      http.get("/api/v1/media/videos/{videoId}/playback", async ({ params, query, response }) => {
        if (query.get("quality") === "original")
          return response(200).json(playback(`/${params.videoId}/file`, { qualities }));
        await held;
        answered();
        return response(200).json(playback("/720p?", { mode: "transcode", quality: "720p", qualities }));
      }),
    );
    const { player, video, next } = await watch("video:blossoms-1");
    await setting(/^画质/, /^720p/);
    next("video:blossoms-2");
    expect(await within(player).findByText("S1 · E2")).toBeVisible();
    release();
    await waitFor(() => expect(answered).toHaveBeenCalled());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(video).toHaveAttribute("src", "/video:blossoms-2/file");
  });

  it("asks for another audio track or quality with what it plays, and sets the speed", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockReturnValue("probably");
    const asks: unknown[] = [];
    const audio = [
      { index: 0, label: "英语", codec: "AAC" },
      { index: 1, label: "国语", codec: "AAC" },
    ];
    serve({
      videos: [detail(resuming, { audio })],
      playback: (_, query) => {
        asks.push(Object.fromEntries(query));
        if (query.get("quality") === "480p") return undefined;
        return { ...remuxed, audio: Math.max(0, Number(query.get("audio"))) };
      },
    });
    const { player, video } = await watch(resuming.id);
    await setting(/^倍速/, /^1.5×/);
    expect(video.playbackRate).toBe(1.5);
    await setting(/^音轨 英语/, /^国语/);
    await press("播放设置");
    expect(await screen.findByRole("menuitem", { name: /^音轨 国语/ })).toBeVisible();
    expect(within(player).getByText("浏览器无法播放 AC3 音频")).toBeVisible();
    await press("播放设置");
    await setting(/^画质/, /^480p/);
    expect(await within(player).findByRole("alert")).toHaveTextContent("内容不存在或已被移除。");
    const caps = "hevc,av1,vp9,webm,ac3,eac3,mkv";
    expect(asks).toEqual([
      { caps, audio: "-1", quality: "original" },
      { caps, audio: "1", quality: "original" },
      { caps, audio: "1", quality: "480p" },
    ]);
  });

  it("converts a file that does not play after all, once, and says when that fails too", async () => {
    serve({ playback: () => playback("/file", { duration: 9300 }) });
    const { player, video, onClose } = await watch(resuming.id);
    fireEvent.loadedMetadata(video);
    fireEvent.error(video);
    const converted =
      "/api/v1/media/videos/video%3Adune/stream?mode=transcode&audio=0&quality=original&caps=&start=600.000";
    expect(video).toHaveAttribute("src", converted);
    expect(within(player).queryByRole("alert")).toBeNull();
    video.currentTime = 0;
    fireEvent.error(video);
    expect(within(player).getByRole("alert")).toHaveTextContent("转码失败，或设备正在为其他人转码。请稍后重试。");
    await press("重试", player);
    expect(within(player).queryByRole("alert")).toBeNull();
    expect(video).toHaveAttribute("src", converted);
    fireEvent.error(video);
    await press("关闭", player);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("says why a video cannot be opened", async () => {
    serve({ videos: [] });
    render(<Player request={{ videoId: "gone" }} onClose={vi.fn()} onNavigate={vi.fn()} onSaved={vi.fn()} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("内容不存在或已被移除。");
  });

  it("plays the next episode eight seconds after the end, at once, or not at all", async () => {
    serve({ videos: [playedEpisode(1), playedEpisode(2, { title: "和平饭店" })] });
    const { player, video, onNavigate } = await watch("video:blossoms-1");
    runs(video, 2700);
    fireEvent.ended(video);
    const next = (await within(player).findByText("8 秒后播放下一集")).parentElement!;
    expect(await within(next).findByText("S1 · E2 和平饭店")).toBeVisible();
    await press("取消", next);
    expect(within(player).queryByText(/秒后播放下一集/)).toBeNull();

    vi.useFakeTimers({ shouldAdvanceTime: true });
    fireEvent.ended(video);
    for (let second = 0; second < 8; second++) {
      expect(onNavigate).not.toHaveBeenCalled();
      await act(async () => vi.advanceTimersByTimeAsync(1000));
    }
    expect(onNavigate.mock.calls).toEqual([["video:blossoms-2"]]);
    vi.useRealTimers();
    fireEvent.ended(video);
    await press("立即播放", player);
    expect(onNavigate.mock.calls).toEqual([["video:blossoms-2"], ["video:blossoms-2"]]);
  });

  it("keeps the keyboard after the next episode loads, and says what its keys did", async () => {
    const fullscreen = vi.fn(async () => undefined);
    vi.stubGlobal("requestAnimationFrame", (run: () => void) => window.setTimeout(run, 0));
    serve({ videos: [playedEpisode(1), playedEpisode(2)] });
    const { player, video, next, onClose } = await watch("video:blossoms-1");
    player.requestFullscreen = fullscreen;
    // The viewer last pressed a control that goes away while the next episode loads.
    within(player).getByRole("button", { name: "选集" }).focus();
    next("video:blossoms-2");
    expect(await within(player).findByText("S1 · E2")).toBeVisible();
    await waitFor(() => expect(player).toHaveFocus());

    const { play, pause } = HTMLMediaElement.prototype;
    const plays = vi.mocked(play).mock.calls.length;
    key(player, " ");
    await waitFor(() => expect(play).toHaveBeenCalledTimes(plays + 1));
    Object.defineProperty(video, "paused", { configurable: true, value: false });
    key(player, " ");
    expect(pause).toHaveBeenCalledOnce();
    for (const [name, says] of [
      ["ArrowDown", "音量 90%"],
      ["ArrowUp", "音量 100%"],
      ["ArrowDown", "音量 90%"],
      ["m", "已静音"],
      ["ArrowRight", "快进 10 秒"],
      ["ArrowLeft", "后退 10 秒"],
    ]) {
      key(player, name);
      expect(within(player).getByText(says)).toBeVisible();
    }
    // The volume is kept for the next video.
    expect([video.volume, video.muted, window.localStorage.getItem("a-nas.media.volume")]).toEqual([0.9, true, "0.9"]);
    key(player, "f");
    expect(fullscreen).toHaveBeenCalledOnce();
    key(player, "Escape");
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("seeks where the progress bar is let go", async () => {
    serve();
    const { player, video } = await watch(film.id);
    const bar = within(player).getByRole("slider", { name: "播放进度" });
    vi.spyOn(bar, "getBoundingClientRect").mockReturnValue({ left: 0, width: 100 } as DOMRect);
    fireEvent.pointerDown(bar, { clientX: 20 });
    fireEvent.pointerMove(bar, { clientX: 50 });
    expect(bar).toHaveAttribute("aria-valuetext", "1:25:00 / 2:50:00");
    expect(video.currentTime).toBe(0);
    fireEvent.pointerUp(bar, { clientX: 50 });
    expect(video.currentTime).toBe(5100);
  });

  it("picks another episode or title without leaving, saving how far this one played", async () => {
    serve({
      libraries: [library, kids],
      videos: [playedEpisode(2), detail(film)],
      shows: [blossoms(episode(1), episode(2), episode(3))],
      titles: (query) => ({ items: query.get("category") === "show" ? [show] : [film], total: 1, genres: [] }),
    });
    const { player, video, onNavigate, next, close } = await watch("video:blossoms-2");
    runs(video, 64);
    await press("选集", player);
    const episodes = await within(player).findByRole("list", { name: "剧集" });
    expect(texts("listitem", episodes)).toEqual(["S1 · E145 分钟", "S1 · E245 分钟正在播放", "S1 · E345 分钟"]);
    await press("S1 · E3 45 分钟", episodes);
    expect(onNavigate).toHaveBeenLastCalledWith("video:blossoms-3");
    expect(within(player).queryByRole("complementary")).toBeNull();

    // The other tab lists the titles of the library this video is from.
    await press("选集", player);
    await userEvent.click(await within(player).findByRole("tab", { name: "片库" }));
    const query = { category: "show", library: "library:films", sort: "added", limit: "80" };
    await waitFor(() => expect(asked).toEqual([query]));
    expect(await within(player).findByRole("list", { name: "影片" })).toHaveTextContent("繁花2023 · 30 集正在播放");
    await press("媒体库：家庭影院，切换到少儿", player);
    await waitFor(() => expect(asked.at(-1)).toEqual({ ...query, library: "library:kids" }));
    await press("选择媒体库", player);
    await userEvent.click(await within(player).findByRole("option", { name: "全部媒体库" }));
    await waitFor(() => expect(asked.at(-1)).toEqual({ category: "show", sort: "added", limit: "80" }));
    await press("电影", player);
    await userEvent.type(within(player).getByRole("textbox", { name: "搜索片库" }), "火");
    await waitFor(() => expect(asked.at(-1)).toEqual({ category: "movie", sort: "name", limit: "80", q: "火" }));
    await press(/^盗火线/, player);
    expect(onNavigate).toHaveBeenLastCalledWith("video:heat");

    // Each video keeps a position of its own.
    writes = [];
    next("video:heat");
    await waitFor(() => expect(video).toHaveAttribute("src", "/video:heat/file"));
    runs(video, 8);
    close();
    await waitFor(() => expect(writes).toEqual([saved(8, "video:heat", 10200)]));
  });

  it("plays a show picked from the library at its next episode", async () => {
    serve({ titles: { items: [show], total: 1, genres: [] } });
    const { player, video, onNavigate } = await watch(film.id);
    runs(video, 64);
    await press("片库", player);
    await press(/^繁花/, player);
    await waitFor(() => expect(onNavigate).toHaveBeenCalledExactlyOnceWith("video:blossoms-1"));
    await waitFor(() => expect(writes).toEqual([saved(64, "video:heat", 10200)]));
  });

  it("keeps the subtitle picked on one episode for the next, and keeps it off once turned off", async () => {
    // Each episode names its tracks with IDs of its own.
    const subtitles = (number: number) => [
      { id: `e${number}-en`, label: "English", language: "en", external: false, default: true },
      { id: `e${number}-zh`, label: "简体中文", language: "zh-Hans", external: true },
    ];
    serve({ videos: [1, 2, 3].map((number) => playedEpisode(number, { subtitles: subtitles(number) })) });
    const { player, next } = await watch("video:blossoms-1");
    const track = () => player.querySelector("track")?.getAttribute("src")?.split("/").at(-1);
    expect(track()).toBe("e1-en");
    await press("字幕", player);
    await userEvent.click(within(player).getByRole("menuitemradio", { name: "简体中文 外挂" }));
    next("video:blossoms-2");
    expect(await within(player).findByText("S1 · E2")).toBeVisible();
    expect(track()).toBe("e2-zh");
    await press("字幕", player);
    await userEvent.click(within(player).getByRole("menuitemradio", { name: "关闭字幕" }));
    next("video:blossoms-3");
    expect(await within(player).findByText("S1 · E3")).toBeVisible();
    expect(track()).toBeUndefined();
  });

  type Track = [id: string, label: string, language?: string, external?: boolean, preferred?: boolean];
  const files: Track[] = [
    ["a", "简体中文", "zh-Hans"],
    ["b", "简体中文", "zh-Hans", true],
    ["c", "English", "en", false, true],
    ["d", "导演评论"],
  ];
  const embedded: Track[] = [
    ["j", "日本語", "jpn", false, true],
    ["e", "English", "eng"],
    ["z", "中文", "chi"],
  ];
  const twins: Track[] = [
    ["s", "简体中文", "chi"],
    ["t", "繁体中文", "chi"],
    ["f", "Forced", "eng"],
    ["l", "Full", "eng"],
    ["x", "繁体中文", "chi", true],
  ];
  it.each<[string, Track[], [language?: string, label?: string, external?: boolean] | "off" | undefined, string]>([
    ["the default when nothing was picked", files, undefined, "c"],
    ["a Chinese file when there is no default", files.slice(0, 2), undefined, "b"],
    ["the same language from the same kind of source", files, ["zh-Hans", "中文", true], "b"],
    ["the same language from another source", files.slice(0, 1), ["zh-Hans", "中文", true], "a"],
    ["a track without a language by its name", files, [undefined, "导演评论"], "d"],
    ["the default for a language it lacks", files, ["ja", "日本語", true], "c"],
    ["eng for en", embedded, ["en", "English", true], "e"],
    ["chi for zh-Hans", embedded, ["zh-Hans", "简体中文", true], "z"],
    ["the same name among one language", twins, ["chi", "繁体中文"], "t"],
    ["the kind of source before the name", twins, ["chi", "简体中文", true], "x"],
    ["the name when only the other kind is left", twins, ["eng", "Full", true], "l"],
    ["the name when the language is undetermined", embedded, ["und", "English"], "e"],
    ["none once turned off", files, "off", "off"],
  ])("starts with %s", (_, tracks, picked, id) => {
    const choice: SubtitleChoice | undefined = Array.isArray(picked)
      ? { language: picked[0], label: picked[1] ?? "", external: picked[2] ?? false }
      : picked;
    const given = tracks.map(([id, label, language, external = false, preferred]) => ({
      id,
      label,
      language,
      external,
      default: preferred,
    }));
    expect(subtitleFor(given, choice)).toBe(id);
  });
});
