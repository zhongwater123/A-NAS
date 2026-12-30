import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { PhotoAiStatus, PhotoAsset, PhotoSearchResults, PhotoText, PhotoTextChange } from "../api.generated";
import { asset, person, photoDetails, privateLibrary, sharedLibrary } from "../test/handlers/photos";
import { scrolls } from "../test/layout";
import { apiError, formOf, http } from "../test/server";
import {
  admin,
  adminLibraries,
  choose,
  dialog,
  mine,
  openPhoto,
  openPhotos,
  pickFiles,
  press,
  reads,
  refuse,
  serve,
  setupPhotosPanel,
  shown,
  sidebar,
  tileOf,
  type User,
  viewed,
  writes,
} from "./testPhotosPanel";

// jsdom decodes no images: the image searched by is the file as it came, but
// for one no browser could read.
vi.mock("./imageSearch", async (original) => ({
  ...(await original<typeof import("./imageSearch")>()),
  prepareImageQuery: async (file: File, name: string) => {
    if (file.name === "broken.png") throw new Error("not an image");
    return { key: `query-${name}-${Math.random()}`, name, blob: file, url: "blob:query", width: 4, height: 3 };
  },
}));

setupPhotosPanel();

const api = "/api/v1/photos";
const cat = { id: "cat", name: "猫", category: "animal", photos: 2, coverId: "photo:cat" };
const orange = { name: "小橘", photos: 2, coverId: "photo:orange" };
const found = (items: PhotoAsset[], more: Partial<PhotoSearchResults> = {}): PhotoSearchResults => ({
  items,
  semantic: true,
  closest: items.length,
  names: 0,
  texts: 0,
  ...more,
});
const assets = (...names: string[]) => names.map((name) => asset(name));
const search = async (user: User, text: string) => {
  const box = await screen.findByRole("searchbox", { name: "搜索照片" });
  await user.clear(box);
  await user.type(box, `${text}{Enter}`);
};
const home = () => screen.findByRole("heading", { name: "alice，您可以用一句话来找照片" });
// sourceOf is the badge that names the library a photo of mixed results is from.
const sourceOf = (name: string) => within(tileOf(name)).queryByTitle(/^来自/)?.textContent;

describe("a search", () => {
  it.each([
    {
      query: "电动车",
      results: found(assets("车", "踏板车", "花园"), { closest: 2 }),
      order: ["车", "踏板车", "— 相关度较低", "花园"],
      says: ["最接近 2 张 · 共 3 张 · 我的图库和共享图库"],
    },
    {
      query: "小明 超市",
      results: found(assets("超市", "小票", "货架", "海"), { closest: 3, names: 1, texts: 1, people: ["小明"] }),
      order: ["超市", "— 照片中的文字匹配“超市”", "小票", "— 画面相近的照片", "货架", "— 相关度较低", "海"],
      says: ["小明的照片 · 最接近 3 张 · 共 4 张 · 我的图库和共享图库"],
    },
    {
      query: "手机",
      results: found(assets("说明书", "手机", "桌子"), {
        closest: 2,
        texts: 1,
        objects: { words: ["手机"], detected: 1, undetected: 5 },
      }),
      order: ["— 照片中的文字匹配“手机”", "说明书", "— 检测到手机的照片", "手机", "— 没有检测到手机的照片", "桌子"],
      says: ["检测到手机的照片 1 张", "还有 5 张尚未识别完", "共 3 张 · 我的图库和共享图库"],
    },
    {
      query: "长颈鹿",
      results: found(assets("动物园", "公园"), {
        closest: 1,
        objects: { words: ["长颈鹿"], detected: 0, undetected: 0 },
      }),
      order: ["动物园", "— 相关度较低", "公园"],
      says: ["没有检测到长颈鹿", "下面是画面最接近的照片"],
    },
    {
      query: "猫和狗",
      results: found([], { objects: { words: ["猫", "狗"], detected: 0, undetected: 3 } }),
      order: [],
      says: ["没有检测到猫和狗", "还有 3 张照片尚未识别完，稍后再搜一次试试。"],
    },
    { query: "黄昏", results: found([]), order: [], says: ["没有找到相关照片"] },
  ])("for $query groups what it found, and says how sure it is", async ({ query, results, order, says }) => {
    serve(
      { timelines: mine(() => assets("家")) },
      http.get("/api/v1/photos/search", ({ response }) => response(200).json(results)),
    );
    const { user } = openPhotos();
    await search(user, query);
    // An element is told by all of its text, which its children may split.
    for (const text of says)
      expect((await screen.findAllByText((_, element) => element?.textContent === text))[0]).toBeVisible();
    const main = screen.getByRole("main");
    expect(
      [...main.querySelectorAll("[role=separator], button[aria-label^='查看 ']")].map((element) =>
        element.getAttribute("aria-label")!.replace(/^查看 (.*)\.jpg$/, "$1"),
      ),
    ).toEqual(order.map((label) => label.replace(/^— /, "")));
    expect(reads).toContain(`${api}/search?q=${encodeURIComponent(query)}&limit=120`);
  });

  it("marks the photos of the shared library, narrows to one library, and starts afresh from 图库", async () => {
    const sea = asset("photo:sea", { libraryId: sharedLibrary.id, uploadedBy: "user:bob" });
    serve(
      { timelines: mine(() => assets("photo:home")) },
      http.get("/api/v1/photos/search", ({ query, response }) => {
        const library = query.get("library");
        return response(200).json(
          found([sea, asset("photo:beach")].filter((photo) => !library || photo.libraryId === library)),
        );
      }),
    );
    const { user } = openPhotos();
    await search(user, "海边");
    expect(await screen.findByText("找到 2 张 · 我的图库和共享图库")).toBeVisible();
    expect([sourceOf("photo:sea.jpg"), sourceOf("photo:beach.jpg")]).toEqual(["共享", undefined]);
    const narrow = async (name: string) =>
      user.click(within(screen.getByRole("radiogroup", { name: "搜索范围" })).getByRole("radio", { name }));
    // Nothing stays chosen once it is no longer shown.
    await choose(user, "photo:beach.jpg");
    expect(screen.getByText("已选 1 张")).toBeVisible();
    await narrow("共享");
    expect(await screen.findByText("找到 1 张 · 共享图库")).toBeVisible();
    expect(screen.queryByText("已选 1 张")).toBeNull();
    expect([shown(), sourceOf("photo:sea.jpg")]).toEqual([["photo:sea.jpg"], undefined]);
    // The choice holds for the next search.
    await search(user, "沙滩");
    await waitFor(() =>
      expect(reads).toContain(`${api}/search?q=%E6%B2%99%E6%BB%A9&limit=120&library=library%3Ashared`),
    );
    await narrow("我的");
    expect(await screen.findByText("找到 1 张 · 我的图库")).toBeVisible();

    await press(user, "返回");
    await home();
    await press(user, "图库");
    await waitFor(() => expect(shown()).toEqual(["photo:home.jpg"]));
    expect(screen.getByRole("searchbox", { name: "搜索照片" })).toHaveValue("");
    await choose(user, "photo:home.jpg");
    await press(user, "AI 聚合");
    await home();
    expect(screen.queryByText("已选 1 张")).toBeNull();
  });

  it("starts on the page of AI 聚合 too, which offers it again after the window was closed", async () => {
    serve(
      {},
      http.get("/api/v1/photos/search", ({ query, response }) =>
        response(200).json(found(query.get("q") === "海边" ? assets("photo:sea") : [])),
      ),
    );
    const { user, unmount } = openPhotos();
    await press(user, "AI 聚合");
    await user.type(await screen.findByRole("searchbox", { name: "用一句话搜索照片" }), "海边{Enter}");
    await waitFor(() => expect(shown()).toEqual(["photo:sea.jpg"]));
    unmount();
    openPhotos();
    await press(user, "AI 聚合");
    await user.click(within(await screen.findByLabelText("最近搜索")).getByRole("button", { name: "海边" }));
    await waitFor(() => expect(shown()).toEqual(["photo:sea.jpg"]));
  });

  it("finds photos similar to the one shown and goes back to where they were asked for", async () => {
    serve(
      { timelines: mine(() => assets("photo:a")) },
      photoDetails(() => assets("photo:sea")),
      http.get("/api/v1/photos/assets/{assetId}/similar", ({ params, response }) =>
        response(200).json(
          params.assetId === "photo:a"
            ? { items: assets("photo:c", "photo:d"), ready: true }
            : { items: [], ready: false },
        ),
      ),
      http.get("/api/v1/photos/search", ({ response }) => response(200).json(found(assets("photo:sea")))),
    );
    const { user } = openPhotos();
    await openPhoto(user, "photo:a.jpg");
    await press(user, "找相似");
    await waitFor(() => expect(shown()).toEqual(["photo:c.jpg", "photo:d.jpg"]));
    expect(screen.getByRole("heading", { name: "相似的照片" })).toBeVisible();
    // The photo they were asked for is named above them.
    expect(within(screen.getByRole("main")).getByText("photo:a.jpg", { selector: "strong" })).toBeVisible();
    await press(user, "返回");
    await waitFor(() => expect(shown()).toEqual(["photo:a.jpg"]));

    await search(user, "海边");
    await openPhoto(user, "photo:sea.jpg");
    await user.keyboard("s");
    expect(await screen.findByText("这张照片还在整理中")).toBeVisible();
    expect(reads).toContain(`${api}/assets/photo%3Asea/similar?limit=120`);
    await press(user, "返回");
    await waitFor(() => expect(shown()).toEqual(["photo:sea.jpg"]));
    expect(screen.getByRole("searchbox", { name: "搜索照片" })).toHaveValue("海边");
  });

  it("goes by an image chosen, dropped or pasted, and sends it again once the photo service let it go", async () => {
    vi.stubGlobal("URL", Object.assign(URL, { revokeObjectURL: () => undefined }));
    let available = true;
    let kept = "";
    const tokens: Array<string | null> = [];
    serve(
      { timelines: mine(() => assets("photo:a")) },
      photoDetails(() => assets("photo:c")),
      http.post("/api/v1/photos/image-searches", async ({ request, response }) => {
        tokens.push(request.headers.get("X-CSRF-Token"));
        if (!available) return response(503).json(apiError("ai_unavailable"));
        kept = `${await (formOf(request).get("file") as File).text()}-${tokens.length}`;
        return response(201).json({ id: kept });
      }),
      http.get("/api/v1/photos/image-searches/{searchId}/assets", ({ params, query, response }) => {
        if (params.searchId !== kept) return response(404).json(apiError("search_expired"));
        if (!kept.startsWith("cat")) return response(200).json({ items: [] });
        // Both pages are of the image sent once.
        if (!query.get("cursor")) return response(200).json({ items: [asset("photo:c")], next: "p2" });
        return response(200).json({ items: [asset("photo:d", { libraryId: sharedLibrary.id })] });
      }),
      http.get("/api/v1/photos/assets/{assetId}/similar", ({ response }) =>
        response(200).json({ items: [], ready: false }),
      ),
    );
    const image = (content: string, name: string) => new File([content], name, { type: "image/png" });
    // The image searched by is named above the results.
    const by = (name: string) =>
      expect(within(screen.getByRole("main", { name: "以图搜图" })).getByText(name)).toBeVisible();
    let picked = image("", "broken.png");
    pickFiles(() => [picked]);
    const { user } = openPhotos();
    await press(user, "以图搜图");
    expect(await screen.findByText("无法读取这张图片，换一张试试")).toBeVisible();
    picked = image("cat", "cat.jpg");
    await press(user, "以图搜图");
    await waitFor(() => expect(shown()).toEqual(["photo:c.jpg", "photo:d.jpg"]));
    by("cat.jpg");
    expect(screen.getByText("2 张")).toBeVisible();
    expect(sourceOf("photo:d.jpg")).toBe("共享");

    kept = "";
    await openPhoto(user, "photo:c.jpg");
    await press(user, "找相似");
    expect(await screen.findByRole("heading", { name: "相似的照片" })).toBeVisible();
    await press(user, "返回");
    await waitFor(() => expect(shown()).toEqual(["photo:c.jpg", "photo:d.jpg"]));
    await press(user, "返回");
    await waitFor(() => expect(shown()).toEqual(["photo:a.jpg"]));

    // Dropped on the search box it is searched by, not uploaded.
    const box = screen.getByRole("search");
    const dataTransfer = { types: ["Files"], files: [image("dog", "dog.png")] };
    fireEvent.dragEnter(screen.getByRole("main"), { dataTransfer });
    fireEvent.dragOver(box, { dataTransfer });
    expect(screen.getByText("松开以图搜图")).toBeVisible();
    fireEvent.drop(box, { dataTransfer });
    expect(await screen.findByText("没有找到相似的照片")).toBeVisible();
    by("dog.png");
    expect(screen.queryByText("松开以图搜图")).toBeNull();

    available = false;
    await press(user, "AI 聚合");
    fireEvent.paste(await screen.findByRole("searchbox", { name: "用一句话搜索照片" }), {
      clipboardData: { files: [image("cat", "image.png")] },
    });
    expect(await screen.findByText("没能识别这张图片", { selector: "strong" })).toBeVisible();
    expect(screen.getByText("暂时无法识别图片，请稍后再试")).toBeVisible();
    by("粘贴的图片");
    available = true;
    await press(user, "重试");
    await waitFor(() => expect(shown()).toEqual(["photo:c.jpg", "photo:d.jpg"]));
    expect(writes).toEqual(Array(5).fill(`POST ${api}/image-searches`));
    expect(new Set(tokens)).toEqual(new Set(["csrf-photo"]));
  });
});

describe("AI 聚合", () => {
  const idle: PhotoAiStatus = { state: "idle", ready: 8, pending: 0, failed: 0, clusters: "ready" };

  it("opens a group of like photos and of a tag, and takes a wrong photo out of either", async () => {
    let inCluster = assets("photo:cat", "photo:fox");
    let tagged = assets("photo:orange", "photo:ginger");
    serve(
      {
        ai: () => idle,
        labels: () => ({ items: [cat, { ...cat, id: "sea", name: "海", category: "nature" }], ready: true }),
        tags: () => [orange],
      },
      http.get("/api/v1/photos/labels/{labelId}/assets", ({ response }) => response(200).json({ items: inCluster })),
      http.delete("/api/v1/photos/assets/{assetId}/ai-labels/{labelId}", ({ params, response }) => {
        inCluster = assets("photo:cat");
        return response(200).json(asset(params.assetId));
      }),
      http.get("/api/v1/photos/tags/{name}/assets", ({ response }) => response(200).json({ items: tagged })),
      http.delete("/api/v1/photos/assets/{assetId}/tags/{name}", ({ params, response }) => {
        tagged = assets("photo:orange");
        return response(200).json(asset(params.assetId));
      }),
      http.post("/api/v1/photos/assets/{assetId}/tags", ({ params, response }) =>
        response(200).json(asset(params.assetId, { tags: ["小橘"] })),
      ),
    );
    const { user } = openPhotos();
    await press(user, "AI 聚合");
    const clusters = within(await screen.findByRole("region", { name: "按内容聚合" }));
    expect(clusters.getByRole("heading", { name: /^动物/ })).toBeVisible();
    expect(clusters.getByRole("button", { name: "打开 海" })).toBeVisible();
    await press(user, "打开 猫");
    expect(await screen.findByText("2 张 · 本地 AI 聚合")).toBeVisible();
    expect(reads).toContain(`${api}/labels/cat/assets?limit=120`);
    await choose(user, "photo:fox.jpg");
    await press(user, "不是猫");
    expect(await screen.findByText("已从“猫”移出 1 张，照片仍在图库中")).toBeVisible();
    expect(shown()).toEqual(["photo:cat.jpg"]);

    await press(user, "返回");
    await press(user, "打开标签 小橘");
    await choose(user, "photo:ginger.jpg");
    await press(user, "去掉标签");
    expect(await screen.findByText("已从 1 张照片上去掉“小橘”")).toBeVisible();
    expect(shown()).toEqual(["photo:orange.jpg"]);
    await press(user, "撤销");
    expect(await screen.findByText("标签“小橘”：已撤销 1 张")).toBeVisible();
    expect(shown()).toEqual(["photo:orange.jpg", "photo:ginger.jpg"]);
    expect(writes).toEqual([
      `DELETE ${api}/assets/photo%3Afox/ai-labels/cat`,
      `DELETE ${api}/assets/photo%3Aginger/tags/%E5%B0%8F%E6%A9%98`,
      `POST ${api}/assets/photo%3Aginger/tags {"name":"小橘"}`,
    ]);
  });

  it("comes back from a group to where it was, and starts from the top when opened from the sidebar", async () => {
    const items = ["猫", "狗", "鸟", "马", "羊", "牛", "熊", "斑马"].map((name) => ({ ...cat, id: name, name }));
    serve(
      { ai: () => idle, labels: () => ({ items, ready: true }) },
      http.get("/api/v1/photos/labels/{labelId}/assets", ({ response }) => response(200).json({ items: [] })),
    );
    const { user } = openPhotos();
    await press(user, "AI 聚合");
    // The page of AI 聚合 scrolls as a whole.
    const page = () => {
      let element: Element = screen.getByRole("region", { name: "按内容聚合" });
      while (!scrolls(element)) element = element.parentElement!;
      return element;
    };
    await press(user, "展开全部 8 类");
    page().scrollTop = 420;
    await press(user, "打开 斑马");
    expect(await screen.findByText("这一类里没有照片了")).toBeVisible();
    await press(user, "返回");
    expect(await screen.findByRole("button", { name: "收起" })).toBeVisible();
    expect(screen.getByRole("button", { name: "打开 斑马" })).toBeVisible();
    expect(page().scrollTop).toBe(420);

    await press(user, "图库");
    await press(user, "AI 聚合");
    expect(await screen.findByRole("button", { name: "展开全部 8 类" })).toBeVisible();
    expect(page().scrollTop).toBe(0);
  });

  it("shows that groups are coming, and lists them only once local AI has settled", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    // The label texts first, then the photos, then nothing waits.
    let phase = 0;
    serve({
      ai: () => ({
        ...idle,
        state: phase === 2 ? "idle" : "working",
        pending: phase === 2 ? 0 : 2,
        clusters: phase ? "ready" : "preparing",
      }),
      labels: () => ({ items: phase === 2 ? [cat] : [], ready: phase > 0 }),
    });
    const { user } = openPhotos();
    await press(user, "AI 聚合");
    expect(await screen.findByRole("region", { name: "按内容聚合", busy: true })).toBeVisible();
    // Any request but for the status would hold the AI work back.
    const asked = () => reads.filter((path) => path.startsWith(`${api}/labels`)).length;
    for (phase = 0; phase < 2; phase++) {
      await vi.advanceTimersByTimeAsync(15_000);
      expect(asked()).toBe(1);
      expect(screen.getByRole("region", { name: "按内容聚合", busy: true })).toBeVisible();
    }
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await screen.findByRole("button", { name: "打开 猫" })).toBeVisible();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(asked()).toBe(2);
  });

  it.each([
    { when: "local AI is sure of no photos", ai: idle },
    { when: "local AI is away", ai: { ...idle, state: "unavailable", pending: 5, clusters: "preparing" } as const },
  ])("leaves the groups out, and says nothing about AI, when $when", async ({ ai }) => {
    serve({ ai: () => ai, tags: () => [orange], labels: () => ({ items: [], ready: !ai.pending }) });
    const { user } = openPhotos();
    await press(user, "AI 聚合");
    expect(await screen.findByRole("region", { name: "你的标签" })).toBeVisible();
    await waitFor(() => expect(document.querySelector("[class*=ph-spinner]")).toBeNull());
    expect(screen.queryByRole("region", { name: "按内容聚合" })).toBeNull();
    expect(screen.queryByText(/未启用|不可用/)).toBeNull();
  });

  it("says when its groups could not be read", async () => {
    serve(
      {},
      http.get("/api/v1/photos/labels", ({ response }) => response(503).json(apiError("photos_unavailable"))),
    );
    const { user } = openPhotos();
    await press(user, "AI 聚合");
    expect(await screen.findByText(/^相册暂时不可用/)).toBeVisible();
  });

  const texts = { read: 2, queued: 3, failed: 1 };
  it.each<{ ai: Partial<PhotoAiStatus>; says?: string }>([
    { ai: {}, says: "已整理全部 8 张可以用自然语言搜索照片" },
    { ai: { state: "working", pending: 2, failed: 1 }, says: "正在整理 8 / 11完成后可以按内容搜索；1 张无法识别" },
    { ai: { state: "paused", reason: "foreground", pending: 2 }, says: "已整理 8 / 10相册空闲 5 分钟后继续整理" },
    { ai: { state: "paused", reason: "busy", pending: 2 }, says: "已整理 8 / 10设备正忙，稍后继续整理" },
    {
      ai: { state: "working", failed: 2, texts },
      says: "正在读取文字 3 / 6读完后可以搜索照片中的文字；2 张无法识别；1 张没能读出",
    },
    { ai: { state: "unavailable" } },
  ])("tells in the sidebar how far local AI is: $says", async ({ ai, says }) => {
    serve({ ai: () => ({ ...idle, ...ai }), timelines: mine(() => assets("photo:a")) });
    openPhotos();
    if (says) await waitFor(() => expect(screen.getByRole("status", { name: "本地 AI 状态" })).toHaveTextContent(says));
    else {
      await screen.findByRole("button", { name: "查看 photo:a.jpg" });
      expect(screen.queryByRole("status", { name: "本地 AI 状态" })).toBeNull();
    }
  });
});

describe("people and pets", () => {
  const ming = person("person:ming", { name: "小明", photos: 3 });
  const nameless = person("person:new", { photos: 2 });
  const dog = person("person:dog", { libraryId: sharedLibrary.id, kind: "dog", hidden: true, photos: 4 });
  const kitty = person("person:cat", { kind: "cat", name: "咪咪", photos: 5 });

  it("are named, hidden and merged, and a wrong photo is taken out of them", async () => {
    let grandma = nameless;
    let failing = false;
    let photos = assets("photo:grandma", "photo:aunt");
    serve(
      { people: () => [ming, kitty, grandma, dog] },
      http.patch("/api/v1/photos/people/{personId}", async ({ request, response }) => {
        if (failing) return response.untyped(refuse(503, "photos_unavailable"));
        grandma = { ...grandma, ...(await request.json()) };
        return response(200).json(grandma);
      }),
      http.get("/api/v1/photos/people/{personId}/assets", ({ response }) => response(200).json({ items: photos })),
      http.delete("/api/v1/photos/people/{personId}/assets/{assetId}", ({ response }) => {
        photos = assets("photo:grandma");
        return response(204).empty();
      }),
      http.post("/api/v1/photos/people/{personId}/merge", ({ response }) => response(200).json(ming)),
    );
    const { user } = openPhotos();
    await press(user, "AI 聚合");
    const row = within(await screen.findByRole("region", { name: "人物与宠物" }));
    const cards = () => row.getAllByRole("button", { name: /^打开 / }).map((card) => card.getAttribute("aria-label"));
    expect(cards()).toEqual(["打开 小明", "打开 咪咪", "打开 未命名"]);
    expect(row.getByText("添加名字")).toBeVisible();
    await press(user, "已隐藏 1 位");
    expect(cards()).toContain("打开 未命名的狗");

    await press(user, "打开 未命名");
    await press(user, "添加名字");
    await user.type(await screen.findByRole("textbox", { name: "名字" }), "奶奶");
    await press(user, "保存");
    expect(await screen.findByRole("heading", { name: "奶奶" })).toBeVisible();
    expect(screen.getByText("搜索“奶奶”就能找到 TA 的照片")).toBeVisible();
    await choose(user, "photo:aunt.jpg");
    await press(user, "不是奶奶");
    expect(await screen.findByText("已从“奶奶”移出 1 张，照片仍在图库中")).toBeVisible();
    expect(shown()).toEqual(["photo:grandma.jpg"]);

    failing = true;
    await press(user, "隐藏");
    expect(await screen.findByText("相册暂时不可用：数据卷未就绪，或此设备尚未启用相册")).toBeVisible();
    failing = false;
    await press(user, "隐藏");
    expect(await screen.findByText(/已隐藏/)).toBeVisible();
    await press(user, "不再隐藏");
    await waitFor(() => expect(screen.queryByText(/已隐藏/)).toBeNull());
    await press(user, "合并到另一个人");
    const picker = await dialog("合并到");
    await user.click(await picker.findByRole("button", { name: /小明/ }));
    expect(await screen.findByText("已把“奶奶”合并到“小明”")).toBeVisible();
    expect(screen.getByRole("heading", { name: "小明" })).toBeVisible();
    const path = `${api}/people/person%3Anew`;
    expect(writes).toEqual([
      `PATCH ${path} {"name":"奶奶"}`,
      `DELETE ${path}/assets/photo%3Aaunt`,
      `PATCH ${path} {"hidden":true}`,
      `PATCH ${path} {"hidden":true}`,
      `PATCH ${path} {"hidden":false}`,
      `POST ${path}/merge {"into":"person:ming"}`,
    ]);
    expect(reads).toContain(`${path}/assets?limit=120`);
  });

  it.each([
    { how: "by choosing someone known", typed: "小", choice: "小明", body: { personId: "person:ming" } },
    { how: "by the name of someone known", typed: "小明", choice: "保存名字", body: { personId: "person:ming" } },
    { how: "by a new name", typed: "小红", choice: "保存名字", body: { name: "小红" } },
  ])("get a face of a photo $how", async ({ typed, choice, body }) => {
    let details = asset("photo:party", { people: [{ occurrenceId: "face:1", kind: "face" }] });
    serve(
      { timelines: mine(() => assets("photo:party")), people: () => [ming, nameless] },
      photoDetails(() => [details]),
      http.put("/api/v1/photos/assets/{assetId}/people/{occurrenceId}", ({ response }) => {
        details = { ...details, people: [{ occurrenceId: "face:1", kind: "face", personId: ming.id, name: "小明" }] };
        return response(200).json(details);
      }),
      http.get("/api/v1/photos/people/{personId}/assets", ({ response }) =>
        response(200).json({ items: assets("photo:party") }),
      ),
    );
    const { user } = openPhotos();
    await openPhoto(user, "photo:party.jpg");
    await press(user, "这是谁？");
    const faces = within(screen.getByRole("region", { name: "照片中的人物" }));
    const known = await faces.findByRole("option", { name: /小明/ });
    await user.type(faces.getByRole("textbox", { name: "名字" }), typed);
    await user.click(choice === "保存名字" ? faces.getByRole("button", { name: choice }) : known);
    await user.click(await faces.findByRole("button", { name: "小明" }));
    expect(await screen.findByRole("heading", { name: "小明" })).toBeVisible();
    expect(writes).toEqual([`PUT ${api}/assets/photo%3Aparty/people/face%3A1 ${JSON.stringify(body)}`]);
    expect(reads).toContain(`${api}/people/person%3Aming/assets?limit=120`);
  });
});

it.each([
  { key: "people", label: "人物与宠物", keeps: /起的名字和做过的更正会保留/ },
  { key: "texts", label: "照片中的文字", keeps: /更正和修改记录会保留/ },
] as const)("turns $label off for the member's own library after asking, and on at once", async (item) => {
  let own = { ...privateLibrary, people: true, texts: true, canSetPeople: true };
  serve(
    {
      libraries: () => [{ ...sharedLibrary, people: true, texts: true, canSetPeople: false }, own],
      people: () => (own.people ? [person("person:ming", { name: "小明" })] : []),
    },
    http.patch("/api/v1/photos/libraries/{libraryId}", async ({ request, response }) => {
      own = { ...own, ...(await request.json()) };
      return response(200).json(own);
    }),
  );
  const { user } = openPhotos();
  await press(user, "AI 聚合");
  await screen.findByRole("button", { name: "打开 小明" });
  await press(user, "本地 AI 设置");
  const settings = await dialog("本地 AI 设置");
  const toggle = () => settings.getByRole("switch", { name: `我的图库的${item.label}` });
  expect(settings.getByRole("switch", { name: `共享图库的${item.label}` })).toBeDisabled();
  expect(within(settings.getByRole("region", { name: "共享图库" })).getByText("由管理员设置")).toBeVisible();
  const title = `关闭我的图库的${item.label}？`;
  // Escape leaves the question, and the settings stay open.
  await user.click(toggle());
  await dialog(title);
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog", { name: title })).toBeNull());
  expect(toggle()).toBeChecked();
  await user.click(toggle());
  const ask = await dialog(title);
  expect(ask.getByText(item.keeps)).toBeVisible();
  await user.click(ask.getByRole("button", { name: "关闭并删除" }));
  expect(await screen.findByText(`已关闭我的图库的${item.label}`)).toBeVisible();
  expect(toggle()).not.toBeChecked();
  // On the page behind the settings the people are gone, and only when it was them.
  const ming = () => screen.queryAllByRole("button", { name: "打开 小明", hidden: true });
  await waitFor(() => expect(ming()).toHaveLength(own.people ? 1 : 0));
  await user.click(toggle());
  await waitFor(() => expect(toggle()).toBeChecked());
  const change = `PATCH ${api}/libraries/library%3Amine`;
  expect(writes).toEqual([`${change} {"${item.key}":false}`, `${change} {"${item.key}":true}`]);
});

describe("the text in a photo", () => {
  const field = (name: string, value: string, more: Partial<PhotoText["fields"][number]> = {}) => ({
    name,
    value,
    read: value,
    passed: true,
    sensitive: false,
    ...more,
  });
  const receipt = (): PhotoText => ({
    status: "read",
    kind: "receipt",
    text: "某某超市\n合计 ¥35.50",
    complete: true,
    model: "reader-1",
    fields: [
      field("日期", "2024年05月06日", {
        correction: { userId: "user:bob", username: "bob", at: "2026-11-05T06:20:00Z" },
      }),
      field("合计", "¥35.80", { passed: false, reasons: ["not_in_text"] }),
    ],
  });
  const panel = async () => within(await screen.findByRole("region", { name: "照片中的文字" }));
  const total = `${api}/assets/photo%3Areceipt/text/fields/${encodeURIComponent("合计")}`;

  function serveReceipt(log: PhotoTextChange[] = []) {
    let text = receipt();
    const change = (name: string, to: Partial<PhotoText["fields"][number]>) => {
      text = { ...text, fields: text.fields.map((item) => (item.name === name ? { ...item, ...to } : item)) };
      return text;
    };
    const correction = { userId: "user:alice", username: "alice", at: "2026-11-06T06:20:00Z" };
    serve(
      { timelines: mine(() => assets("photo:receipt")), texts: { "photo:receipt": () => text } },
      http.put("/api/v1/photos/assets/{assetId}/text/fields/{field}", async ({ params, request, response }) => {
        const { value } = await request.json();
        return response(200).json(change(params.field, { value, passed: true, reasons: undefined, correction }));
      }),
      http.delete("/api/v1/photos/assets/{assetId}/text/fields/{field}", ({ params, response }) => {
        const read = receipt().fields.find((item) => item.name === params.field)!;
        return response(200).json(change(params.field, { ...read, correction: undefined }));
      }),
      http.get("/api/v1/photos/assets/{assetId}/text/changes", ({ response }) => response(200).json({ items: log })),
    );
  }

  it("shows what was read, and lets a member correct a field, take that back or confirm the reading", async () => {
    serveReceipt();
    const { user } = openPhotos();
    await openPhoto(user, "photo:receipt.jpg");
    const text = await panel();
    // VNAS, reading the desktop for the member, skips the panel: it shows in
    // full what an assistant knows only as handles.
    expect(screen.getByRole("region", { name: "照片中的文字" })).toHaveAttribute(
      "data-vnas-private",
      "照片上读出的文字",
    );
    expect(text.getByText("小票")).toBeVisible();
    expect(text.getByText("机器识别")).toBeVisible();
    expect(text.getByText(/bob 更正于/)).toBeVisible();
    expect(text.getByText(/待核对：全文里找不到/)).toBeVisible();

    const pencil = () => text.getByRole("button", { name: "更正合计" });
    await user.click(pencil());
    expect(text.getByRole("textbox", { name: "更正合计" })).toHaveValue("¥35.80");
    await user.keyboard("{Control>}a{/Control}¥35.50{Enter}");
    expect(await text.findByText(/alice 更正于/)).toBeVisible();
    expect(text.getByText("¥35.50")).toBeVisible();
    expect(text.queryByText(/待核对/)).toBeNull();
    // The pencil takes the focus back, so that the viewer's keys keep working.
    await waitFor(() => expect(pencil()).toHaveFocus());
    await user.click(pencil());
    await user.keyboard("{Escape}");
    expect(text.queryByRole("textbox")).toBeNull();
    expect(pencil()).toHaveFocus();

    await user.click(within(pencil().closest("li")!).getByRole("button", { name: /恢复识别结果/ }));
    expect(await text.findByText("¥35.80")).toBeVisible();
    await user.click(text.getByRole("button", { name: "确认" }));
    await waitFor(() => expect(text.queryByText(/待核对/)).toBeNull());
    expect(writes).toEqual([`PUT ${total} {"value":"¥35.50"}`, `DELETE ${total}`, `PUT ${total} {"value":"¥35.80"}`]);
    // The whole text opens with the space bar too, which starts no slideshow.
    text.getByText("全文").closest("summary")!.focus();
    await user.keyboard(" ");
    expect(screen.queryByRole("dialog", { name: "幻灯片" })).toBeNull();
    expect(text.getByText(/^某某超市\s+合计 ¥35.50$/)).toBeInTheDocument();
  });

  it("lists who changed what from which library, each with the way back it has", async () => {
    const by = { userId: "user:bob", username: "bob", at: "2026-11-05T06:20:00Z" };
    const shared = { ...by, library: { id: sharedLibrary.id, kind: "shared" as const }, restored: false };
    // Newest first: the total was corrected twice and then restored, the date confirmed.
    const log: PhotoTextChange[] = [
      { ...shared, field: "合计", old: "¥35.50", new: "¥35.80", restored: true },
      { ...shared, field: "合计", old: "¥36.00", new: "¥35.50" },
      { ...shared, field: "合计", old: "¥35.80", new: "¥36.00" },
      { ...shared, field: "日期", old: "2024年05月06日", new: "2024年05月06日" },
    ];
    serveReceipt(log);
    const { user } = openPhotos();
    await openPhoto(user, "photo:receipt.jpg");
    const text = await panel();
    await user.click(text.getByText("修改记录"));
    expect(await text.findAllByText(/^bob · .* · 共享图库$/)).toHaveLength(4);
    const changes = () => text.getAllByRole("listitem").filter((item) => item.textContent?.startsWith("bob"));
    expect(changes().map((item) => item.textContent?.replace(/^bob · .* · 共享图库/, ""))).toEqual([
      "合计：恢复为识别结果 ¥35.80改回",
      "合计：¥36.00 → ¥35.50改回",
      "合计：¥35.80 → ¥36.00",
      "日期：确认 2024年05月06日改回",
    ]);
    log.unshift({ ...shared, field: "合计", old: "¥35.80", new: "¥35.50" });
    await user.click(text.getByRole("button", { name: "把合计改回 ¥35.50" }));
    // The list is read again after a change.
    await waitFor(() => expect(changes()).toHaveLength(5));
    await user.click(text.getByRole("button", { name: "把日期改回识别结果" }));
    // A change made while the list is closed is in it once it opens again.
    const restore = () => text.getByRole("button", { name: "恢复识别结果" });
    await waitFor(() => expect(restore()).toBeEnabled());
    await user.click(text.getByText("修改记录"));
    log.unshift({ ...shared, field: "合计", old: "¥35.50", new: "¥35.80", restored: true });
    await user.click(restore());
    await user.click(text.getByText("修改记录"));
    await waitFor(() => expect(changes()).toHaveLength(6));
    expect(writes).toEqual([
      `PUT ${total} {"value":"¥35.50"}`,
      `DELETE ${total.replace(encodeURIComponent("合计"), encodeURIComponent("日期"))}`,
      `DELETE ${total}`,
    ]);
  });

  it("is read-only in a member's library viewed under a grant", async () => {
    serve({
      libraries: adminLibraries,
      timelines: { [viewed.id]: () => assets("photo:receipt") },
      texts: { "photo:receipt": receipt },
    });
    const { user } = openPhotos(admin);
    await user.click(await (await sidebar()).findByRole("tab", { name: "alice" }));
    await openPhoto(user, "photo:receipt.jpg");
    const text = await panel();
    expect(text.getByText(/待核对/)).toBeVisible();
    expect(text.queryByRole("button", { name: /更正|确认|恢复/ })).toBeNull();
    expect(text.getByRole("button", { name: "复制合计" })).toBeEnabled();
  });
});
