import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { HttpResponse } from "msw";
import { expect, it, vi } from "vitest";

import { entry, filesHandlers, folder, ownSpace, sharedSpace, space } from "../../../test/handlers/files";
import { apiError, http, server } from "../../../test/server";
import { type NasVideo, projectFileKey } from "../../app/shell";
import { VenusFake } from "../../mocks/fake";
import { NasPicker } from "./NasPicker";

function open(extra: Partial<React.ComponentProps<typeof NasPicker>> = {}) {
  const onPick = vi.fn<(videos: NasVideo[], folderName?: string) => Promise<void>>().mockResolvedValue(undefined);
  const onBack = vi.fn();
  const view = render(
    <QueryClientProvider client={new QueryClient()}>
      <NasPicker {...extra} onBack={onBack} onPick={onPick} />
    </QueryClientProvider>,
  );
  return { ...view, onPick, onBack };
}

async function click(name: string) {
  fireEvent.click(await screen.findByRole("button", { name }));
}

const names = (onPick: ReturnType<typeof open>["onPick"]) => onPick.mock.calls[0][0].map(({ file }) => file.name);

/** Answers each registration only when told to, by name. */
function heldReads() {
  const held = new Map<string, (ok?: boolean) => void>();
  const aborted: string[] = [];
  const handler = http.post("/api/v1/photos/nas-videos", async ({ request, response }) => {
    const body = await request.json();
    const ok = await new Promise<boolean>((resolve) => {
      held.set(body.name, (ok = true) => {
        held.delete(body.name);
        resolve(ok);
      });
      request.signal.addEventListener("abort", () => {
        aborted.push(body.name);
        resolve(true);
      });
    });
    return ok ? response(200).json(video("ref:" + body.entryId)) : response(404).json(apiError("not_found"));
  });
  return { held, aborted, handler };
}

const video = (assetId: string) => ({ assetId, duration: 8, width: 1920, height: 1080 });

it("excludes hidden files before pagination and registers only the selected originals", async () => {
  const sidecars = Array.from({ length: 107 }, (_, i) => entry(`._视频-${i}.MOV`, { sizeBytes: 4096 }));
  const originals = Array.from({ length: 33 }, (_, i) => entry(`视频-${i + 1}.MOV`));
  const seen: string[] = [];
  server.use(
    http.post("/api/v1/photos/nas-videos", async ({ request, response }) => {
      const body = await request.json();
      seen.push(body.name);
      return response(200).json(video("ref:" + body.entryId));
    }),
    ...filesHandlers({
      spaces: [sharedSpace],
      entries: [...sidecars, entry(".hidden.mp4"), ...originals],
    }),
  );
  const { onPick } = open();
  await click("共享空间");
  await screen.findByText("1 / 2");
  expect(screen.queryByRole("button", { name: /^\./ })).not.toBeInTheDocument();
  await click("视频-2.MOV");
  await click("下一页");
  await click("视频-33.MOV");
  await click("导入所选视频");
  await waitFor(() => expect(onPick).toHaveBeenCalledTimes(1));
  // Read at the same time, and given in the order chosen.
  expect(seen).toHaveLength(2);
  expect(names(onPick)).toEqual(["视频-2.MOV", "视频-33.MOV"]);
});

it("explains a rejected file name in the NAS picker", async () => {
  server.use(
    http.post("/api/v1/photos/nas-videos", ({ response }) => response(422).json(apiError("validation_failed"))),
    ...filesHandlers({ spaces: [sharedSpace], entries: [entry("clip.mov")] }),
  );
  const { onPick } = open();
  await click("共享空间");
  await click("clip.mov");
  await click("导入所选视频");
  expect(await screen.findByRole("alert")).toHaveTextContent("文件名不符合要求，请重新选择视频原片");
  expect(onPick).not.toHaveBeenCalled();
});

it("registers only the selected videos in order without fetching any original", async () => {
  const day = folder("一日游");
  const first = entry("a.mp4", { parentId: day.id });
  const second = entry("b.MOV", { spaceId: ownSpace.id });
  const seen: unknown[] = [];
  const downloads = vi.fn();
  server.use(
    http.post("/api/v1/photos/nas-videos", async ({ request, response }) => {
      const body = await request.json();
      seen.push(body);
      return response(200).json(video("ref:" + body.entryId));
    }),
    http.get("/api/v1/files/{fileId}/content", () => {
      downloads();
      return HttpResponse.error();
    }),
    ...filesHandlers({
      spaces: [
        sharedSpace,
        ownSpace,
        space("other", { kind: "private", viewing: { grantId: "a", expiresAt: "2028-01-01T00:00:00Z" } }),
      ],
      entries: [
        day,
        first,
        second,
        entry("photo.jpg"),
        entry("empty.mp4", { sizeBytes: 0 }),
        entry("huge.mov", { sizeBytes: 5 * 1024 ** 3 }),
      ],
    }),
  );
  const { onPick } = open();
  await click("共享空间");
  await click("一日游");
  await click(first.name);
  await click("返回上一级");
  await screen.findByText("一日游");
  for (const name of ["photo.jpg", "empty.mp4", "huge.mov"]) expect(screen.queryByText(name)).not.toBeInTheDocument();
  await click("返回上一级");
  await click("个人空间");
  await click(second.name);
  expect(seen).toEqual([]);
  await click("导入所选视频");
  await waitFor(() => expect(onPick).toHaveBeenCalledTimes(1));
  expect(seen).toHaveLength(2);
  expect(seen).toEqual(
    expect.arrayContaining(
      [first, second].map((f) => ({ entryId: f.id, name: f.name, size: f.sizeBytes, modifiedAt: f.modifiedAt })),
    ),
  );
  expect(downloads).not.toHaveBeenCalled();
  expect(onPick.mock.calls[0][0].map(({ file }) => [file.name, file.nasAssetId, file.read])).toEqual([
    [first.name, "ref:" + first.id, true],
    [second.name, "ref:" + second.id, true],
  ]);
});

it("disables an attached video and leaves missing originals selectable", async () => {
  const entries = [entry("local.mp4"), entry("missing.mov")];
  const { project } = new VenusFake().create(
    "nas",
    entries.map(({ name, sizeBytes, modifiedAt }) => ({ name, size: sizeBytes, modifiedAt, read: true, duration: 8 })),
  );
  const recoverable = new Set([projectFileKey(project.files[1])]);
  server.use(...filesHandlers({ spaces: [sharedSpace], entries }));
  open({ work: project, recoverable });
  await click("共享空间");
  expect(await screen.findByRole("button", { name: entries[0].name })).toBeDisabled();
  expect(screen.getByRole("button", { name: entries[1].name })).toBeEnabled();
});

it("never commits a partial batch when a source disappears and allows retry", async () => {
  const entries = [entry("a.mp4"), entry("b.mp4")];
  let missing = true;
  server.use(
    http.post("/api/v1/photos/nas-videos", async ({ request, response }) => {
      const body = await request.json();
      if (missing && body.entryId === entries[1].id) return HttpResponse.error();
      return response(200).json(video("ref:" + body.entryId));
    }),
    ...filesHandlers({ spaces: [sharedSpace], entries }),
  );
  const { onPick } = open();
  await click("共享空间");
  await click("a.mp4");
  await click("b.mp4");
  await click("导入所选视频");
  expect(await screen.findByRole("alert")).toHaveTextContent("b.mp4");
  expect(onPick).not.toHaveBeenCalled();
  missing = false;
  await click("重试读取");
  await waitFor(() => expect(onPick).toHaveBeenCalledTimes(1));
  expect(onPick.mock.calls[0][0]).toHaveLength(2);
});

it("does not fall back to file content when the server has no direct reference route", async () => {
  const downloads = vi.fn();
  server.use(
    http.post("/api/v1/photos/nas-videos", ({ response }) => response.untyped(new HttpResponse(null, { status: 404 }))),
    http.get("/api/v1/files/{fileId}/content", () => {
      downloads();
      return HttpResponse.error();
    }),
    ...filesHandlers({ spaces: [sharedSpace], entries: [entry("old.mp4")] }),
  );
  const { onPick } = open();
  await click("共享空间");
  await click("old.mp4");
  await click("导入所选视频");
  expect(await screen.findByRole("alert")).toHaveTextContent("old.mp4");
  expect(downloads).not.toHaveBeenCalled();
  expect(onPick).not.toHaveBeenCalled();
});

it("reports a missing or revoked NAS original without disclosing the reason", async () => {
  server.use(
    http.post("/api/v1/photos/nas-videos", ({ response }) => response(404).json(apiError("not_found"))),
    ...filesHandlers({ spaces: [sharedSpace], entries: [entry("removed.mov")] }),
  );
  const { onPick } = open();
  await click("共享空间");
  await click("removed.mov");
  await click("导入所选视频");
  expect(await screen.findByRole("alert")).toHaveTextContent("原片已移动、已删除或当前无法访问");
  expect(onPick).not.toHaveBeenCalled();
});

it("uses only available storage, paginates and lets the member return to local import", async () => {
  const entries = Array.from({ length: 31 }, (_, i) => entry("clip" + i + ".mov"));
  server.use(...filesHandlers({ spaces: [sharedSpace], entries }));
  const { onBack } = open();
  await click("共享空间");
  await click("下一页");
  await click("clip30.mov");
  await click("上一页");
  await click("返回上一级");
  await click("返回导入方式");
  expect(onBack).toHaveBeenCalledOnce();
});

it("shows a usable empty state if the trial has no NAS space", async () => {
  server.use(...filesHandlers());
  open();
  await screen.findByText(/暂无可用的 NAS/);
  expect(screen.getByRole("button", { name: "导入所选视频" })).toBeDisabled();
});

it.each(["cancel", "close"])("aborts an in-flight read on %s", async (action) => {
  let signal: AbortSignal | undefined;
  server.use(
    http.post("/api/v1/photos/nas-videos", async ({ request, response }) => {
      signal = request.signal;
      await new Promise<void>((resolve) => request.signal.addEventListener("abort", () => resolve(), { once: true }));
      return response(200).json(video("ref"));
    }),
    ...filesHandlers({ spaces: [sharedSpace], entries: [entry("sea.mp4")] }),
  );
  const { onPick, unmount } = open();
  await click("共享空间");
  await click("sea.mp4");
  await click("导入所选视频");
  await waitFor(() => expect(signal).toBeDefined());
  if (action === "cancel") await click("取消读取");
  else unmount();
  await waitFor(() => expect(signal?.aborted).toBe(true));
  expect(onPick).not.toHaveBeenCalled();
});

it("selects every video of the folder at once, on all its pages, and leaves out those taken back", async () => {
  const day = folder("第二天");
  const entries = Array.from({ length: 65 }, (_, i) => entry(`v${String(i + 1).padStart(2, "0")}.mp4`));
  server.use(
    http.post("/api/v1/photos/nas-videos", async ({ request, response }) =>
      response(200).json(video("ref:" + (await request.json()).entryId)),
    ),
    ...filesHandlers({
      spaces: [sharedSpace],
      entries: [day, entry("inside.mp4", { parentId: day.id }), entry("photo.jpg"), ...entries],
    }),
  );
  const { onPick } = open();
  await screen.findByText("共享空间");
  expect(screen.queryByRole("button", { name: "全选" })).not.toBeInTheDocument();
  await click("共享空间");
  await click("全选");
  expect(screen.getByText(/^已选 65 个/)).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "取消全选" })).toBeEnabled();
  await click("v02.mp4");
  await click("下一页");
  await click("v40.mp4");
  expect(screen.getByText(/^已选 63 个/)).toBeInTheDocument();
  // Two are free again, so the button takes the whole folder once more.
  expect(screen.getByRole("button", { name: "全选" })).toBeEnabled();
  await click("导入所选视频");
  await waitFor(() => expect(onPick).toHaveBeenCalledTimes(1));
  expect(names(onPick)).toEqual(entries.map((e) => e.name).filter((name) => name !== "v02.mp4" && name !== "v40.mp4"));
});

it("takes back only this folder's videos and keeps those chosen elsewhere", async () => {
  const day = folder("第二天");
  server.use(
    ...filesHandlers({
      spaces: [sharedSpace],
      entries: [day, entry("inside.mp4", { parentId: day.id }), entry("a.mp4"), entry("b.mp4")],
    }),
  );
  open();
  await click("共享空间");
  await click("第二天");
  await click("inside.mp4");
  await click("返回上一级");
  await click("全选");
  expect(screen.getByText(/^已选 3 个/)).toBeInTheDocument();
  await click("取消全选");
  expect(screen.getByText(/^已选 1 个/)).toBeInTheDocument();
});

it("fills the project up to its limit, says how many are left out, and skips what it has", async () => {
  const kept = Array.from({ length: 150 }, (_, i) => entry(`kept-${i}.mp4`));
  const more = Array.from({ length: 80 }, (_, i) => entry(`more-${String(i).padStart(2, "0")}.mp4`));
  const { project } = new VenusFake().create(
    "nas",
    kept.map(({ name, sizeBytes, modifiedAt }) => ({ name, size: sizeBytes, modifiedAt, read: true, duration: 8 })),
  );
  // The first of them lost its original: it has its place already.
  const recoverable = new Set([projectFileKey(project.files[0])]);
  server.use(
    http.post("/api/v1/photos/nas-videos", async ({ request, response }) =>
      response(200).json(video("ref:" + (await request.json()).entryId)),
    ),
    ...filesHandlers({ spaces: [sharedSpace], entries: [...kept, ...more] }),
  );
  const { onPick } = open({ work: project, recoverable });
  await click("共享空间");
  await click("全选");
  expect(screen.getByText(/^已选 51 个/)).toBeInTheDocument();
  expect(screen.getByText("每件作品最多添加 200 个视频，此文件夹还有 30 个没有选上")).toBeInTheDocument();
  await click("导入所选视频");
  await waitFor(() => expect(onPick).toHaveBeenCalledTimes(1));
  expect(names(onPick)).toEqual(["kept-0.mp4", ...more.slice(0, 50).map((e) => e.name)]);
});

it("reads four at a time and keeps the order chosen whichever is done first", async () => {
  const { held, handler } = heldReads();
  const entries = ["a", "b", "c", "d", "e", "f"].map((name) => entry(name + ".mp4"));
  server.use(handler, ...filesHandlers({ spaces: [sharedSpace], entries }));
  const { onPick } = open();
  await click("共享空间");
  await click("全选");
  await click("导入所选视频");
  await waitFor(() => expect([...held.keys()].sort()).toEqual(["a.mp4", "b.mp4", "c.mp4", "d.mp4"]));
  expect(screen.getByRole("status")).toHaveTextContent("正在读取 1 / 6");
  held.get("d.mp4")?.();
  await waitFor(() => expect(held.has("e.mp4")).toBe(true));
  expect(held.size).toBe(4);
  expect(screen.getByRole("status")).toHaveTextContent("正在读取 2 / 6");
  expect(screen.getByText("a.mp4")).toBeInTheDocument();
  for (const name of ["e.mp4", "c.mp4", "b.mp4", "a.mp4"]) held.get(name)?.();
  await waitFor(() => expect(held.has("f.mp4")).toBe(true));
  held.get("f.mp4")?.();
  await waitFor(() => expect(onPick).toHaveBeenCalledTimes(1));
  expect(names(onPick)).toEqual(entries.map((e) => e.name));
});

it("stops the other reads at the first failure, names it, and keeps the selection", async () => {
  const { held, aborted, handler } = heldReads();
  const entries = ["a", "b", "c", "d", "e"].map((name) => entry(name + ".mp4"));
  server.use(handler, ...filesHandlers({ spaces: [sharedSpace], entries }));
  const { onPick } = open();
  await click("共享空间");
  await click("全选");
  await click("导入所选视频");
  await waitFor(() => expect(held.size).toBe(4));
  held.get("c.mp4")?.(false);
  expect(await screen.findByRole("alert")).toHaveTextContent("未能读取「c.mp4」");
  await waitFor(() => expect(aborted.sort()).toEqual(["a.mp4", "b.mp4", "d.mp4"]));
  expect(held.has("e.mp4")).toBe(false);
  expect(screen.getByText(/^已选 5 个/)).toBeInTheDocument();
  expect(onPick).not.toHaveBeenCalled();
});

it("reads in a browser without AbortSignal.any, as Safari before 17.4", async () => {
  const any = Object.getOwnPropertyDescriptor(AbortSignal, "any")!;
  Object.defineProperty(AbortSignal, "any", { ...any, value: undefined });
  try {
    server.use(
      http.post("/api/v1/photos/nas-videos", ({ response }) => response(200).json(video("ref"))),
      ...filesHandlers({ spaces: [sharedSpace], entries: [entry("a.mp4")] }),
    );
    const { onPick } = open();
    await click("共享空间");
    await click("全选");
    await click("导入所选视频");
    await waitFor(() => expect(onPick).toHaveBeenCalledTimes(1));
  } finally {
    Object.defineProperty(AbortSignal, "any", any);
  }
});

it("gives the name of the one folder that holds every video, and none for several or a space's top", async () => {
  const inside = (name: string, parentId: string) => entry(name, { parentId });
  server.use(
    http.post("/api/v1/photos/nas-videos", async ({ request, response }) =>
      response(200).json(video("ref:" + (await request.json()).entryId)),
    ),
    ...filesHandlers({
      spaces: [sharedSpace],
      entries: [
        folder("云南"),
        folder("大理", { parentId: "folder:云南" }),
        entry("top.mov"),
        inside("a.mov", "folder:云南"),
        inside("b.mov", "folder:云南"),
        inside("c.mov", "folder:大理"),
      ],
    }),
  );
  const { onPick } = open();
  const named = async (times: number) => {
    await click("导入所选视频");
    await waitFor(() => expect(onPick).toHaveBeenCalledTimes(times));
    const [items, name] = onPick.mock.calls[times - 1];
    return [items.map(({ file }) => file.name), name];
  };
  await click("共享空间");
  await click("top.mov");
  expect(await named(1)).toEqual([["top.mov"], undefined]);
  await click("top.mov");
  await click("云南");
  await click("全选");
  expect(await named(2)).toEqual([["a.mov", "b.mov"], "云南"]);
  // One more from the folder inside it: they are of two folders.
  await click("大理");
  await click("c.mov");
  expect(await named(3)).toEqual([["a.mov", "b.mov", "c.mov"], undefined]);
  // Only those of the inner folder: its own name, not the outer one's.
  await click("清空选择");
  await click("c.mov");
  expect(await named(4)).toEqual([["c.mov"], "大理"]);
});
