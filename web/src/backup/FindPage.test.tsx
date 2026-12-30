import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse } from "msw";
import { describe, expect, it, vi } from "vitest";

import { announceRestored } from "../files/changes";
import {
  answerRestores,
  familyShot,
  hoursAgo,
  liveDocs,
  manual,
  nightly,
  openCenter,
  personal,
  plan,
  restored,
  serve,
  shared,
} from "../test/backupCenter";
import { deferred } from "../test/deferred";
import { apiError, http, server } from "../test/server";
import type { RemovedEntry, SnapshotMatch, SnapshotVersion } from "./api";

const refuse = (status: number, code = "request_failed") => HttpResponse.json(apiError(code), { status });
const listing = (items: object[] = [], truncated = false) => HttpResponse.json({ items, truncated });

// gone is a file at the root of its space, last seen in a snapshot.
const gone = (name: string, seen = nightly, more: Partial<RemovedEntry> = {}): RemovedEntry => ({
  path: name,
  name,
  kind: "file",
  sizeBytes: 4096,
  fileCount: 1,
  snapshotId: seen.id,
  snapshotName: seen.name,
  origin: seen.origin,
  entryId: `entry:${name}`,
  lastSeenAt: seen.createdAt,
  ...more,
});
const version = (seen = nightly, more: Partial<SnapshotVersion> = {}): SnapshotVersion => ({
  snapshotId: seen.id,
  snapshotName: seen.name,
  origin: seen.origin,
  createdAt: seen.createdAt,
  entryId: "entry:version",
  sizeBytes: 1024,
  snapshots: 1,
  oldestAt: seen.createdAt,
  ...more,
});
const match = (path: string, more: Partial<SnapshotMatch> = {}): SnapshotMatch => ({
  path,
  name: path.split("/").at(-1)!,
  kind: "file",
  inSpace: false,
  versions: [version()],
  ...more,
});

// open goes to 找回文件 and, given a term, searches for it.
async function open(term?: string, props?: Parameters<typeof openCenter>[1]) {
  const center = await openCenter("找回文件", props);
  const field = await screen.findByRole("textbox", { name: "在快照中查找" });
  if (term) await center.user.type(field, term);
  return { ...center, field };
}

describe("what was deleted recently", () => {
  const contracts = gone("合同", nightly, { kind: "directory", sizeBytes: 3_145_728, fileCount: 2, inTrash: true });
  const photo = gone("照片.jpg", manual, { path: "相片/照片.jpg" });
  const recipe = gone("菜谱.docx", familyShot, { path: "家庭/菜谱.docx" });
  const names = () => screen.getAllByRole("listitem").map((item) => item.querySelector("strong")?.title);

  it("is listed from every space, newest first, before anything is typed", async () => {
    serve({ removed: { [personal.id]: [photo, contracts], [shared.id]: [recipe] } });
    const onOpenTrash = vi.fn();
    const { user } = await open(undefined, { onOpenTrash });
    const list = within(await screen.findByRole("region", { name: "最近删除或移走" }));
    await waitFor(() => expect(names()).toEqual(["合同", "照片.jpg", "菜谱.docx"]));
    expect(list.getByText("3 项")).toBeVisible();
    const [first, second, third] = list.getAllByRole("listitem");
    expect(within(first).getByText("2 个文件 · 3.0 MiB")).toBeVisible();
    expect(within(first).queryByRole("link")).toBeNull();
    expect(within(second).getByText("个人空间 / 相片")).toBeVisible();
    expect(within(second).getByText("昨天 06:00 还在")).toBeVisible();
    expect(within(second).getByRole("link", { name: "下载 照片.jpg" })).toHaveAttribute(
      "href",
      `/api/v1/snapshots/snapshot%3Amanual/entries/${encodeURIComponent(photo.entryId)}/content`,
    );
    expect(within(third).getByText("共享空间 / 家庭")).toBeVisible();
    await user.click(list.getByRole("button", { name: "在回收站中" }));
    expect(onOpenTrash).toHaveBeenCalledOnce();
    await user.click(screen.getByRole("radio", { name: "个人空间" }));
    await waitFor(() => expect(names()).toEqual(["合同", "照片.jpg"]));
  });

  it("is restored from there and then no longer listed", async () => {
    const removed = { [personal.id]: [contracts] };
    serve({ removed });
    const sent = answerRestores((restore) => {
      removed[personal.id] = [];
      return restored(restore);
    });
    const { user } = await open(undefined, { onOpenTrash: vi.fn() });
    await user.click(await screen.findByRole("button", { name: "恢复 合同" }));
    const dialog = within(screen.getByRole("dialog", { name: "恢复文件夹" }));
    // The recycle bin holds what it was when deleted, newer than the snapshot.
    expect(dialog.getByRole("button", { name: "去回收站还原" })).toBeVisible();
    await waitFor(() => expect(dialog.getByRole("button", { name: "恢复" })).toBeEnabled());
    await user.click(dialog.getByRole("button", { name: "恢复" }));
    expect(await screen.findByText("已恢复“合同”到 个人空间")).toBeVisible();
    expect(sent).toEqual([
      { snapshotId: nightly.id, entryId: contracts.entryId, body: { parentId: "", name: "合同" } },
    ]);
    expect(await screen.findByText("快照里的文件都还在")).toBeVisible();
  });

  it("is compared again after another window restored something, in that space only", async () => {
    serve({ removed: { [personal.id]: [contracts, photo], [shared.id]: [recipe] } });
    await open();
    await waitFor(() => expect(names()).toHaveLength(3));
    const reply = deferred();
    server.use(
      http.get("/api/v1/spaces/{spaceId}/removed-entries", ({ params, response }) =>
        params.spaceId === personal.id
          ? reply.promise.then(() => response(200).json({ items: [contracts], truncated: false }))
          : response.untyped(refuse(503)),
      ),
    );
    act(() => announceRestored(personal.id));
    // What was missing before the restore may be back.
    await waitFor(() => expect(names()).toEqual(["菜谱.docx"]));
    expect(screen.getByText("正在比对快照与现在的空间…")).toBeVisible();
    reply.resolve();
    await waitFor(() => expect(names()).toEqual(["合同", "菜谱.docx"]));
  });
});

describe("searching the snapshots", () => {
  it("finds every version of a file, the exact name first, and restores the one chosen", async () => {
    const old = { ...manual, id: "snapshot:old", name: "旧", createdAt: hoursAgo(200) };
    const wanted = match("文档/计划.docx", {
      versions: [
        version(nightly, {
          entryId: plan.id,
          sizeBytes: 2048,
          modifiedAt: hoursAgo(40),
          snapshots: 2,
          oldestAt: hoursAgo(30),
        }),
        version(manual),
        version(old, { entryId: "entry:old" }),
        version({ ...old, id: "snapshot:older" }),
      ],
    });
    const book = match("共享资料/我的计划.docx", { inSpace: true, versions: [version(familyShot, { current: true })] });
    serve({ matches: { [personal.id]: [match("归档/旧计划.docx"), wanted], [shared.id]: [book] } });
    const sent = answerRestores(restored);
    const { user, field } = await open("计划.docx");
    expect(await screen.findByText("找到 3 项")).toBeVisible();
    const cards = [...screen.getByText("找到 3 项").nextElementSibling!.children].map((card) => card as HTMLElement);
    expect(cards.map((card) => card.querySelector("header")!.textContent)).toEqual([
      "计划.docx个人空间 / 文档已不在空间中4 个版本",
      "旧计划.docx个人空间 / 归档已不在空间中1 个版本",
      "我的计划.docx共享空间 / 共享资料1 个版本",
    ]);
    // The version the space holds now has nothing to restore.
    expect(within(cards[2]).getByText("当前版本")).toBeVisible();
    expect(within(cards[2]).queryByRole("button", { name: "恢复" })).toBeNull();

    const card = within(cards[0]);
    expect(card.getAllByRole("listitem").map((row) => row.textContent)).toEqual([
      "修改于 10月10日 20:00 · 2.0 KiB最新保存在 2 份快照中 · 昨天 至 今天恢复",
      "版本 · 1.0 KiB保存在快照“交付前” · 昨天 06:00恢复",
      "版本 · 1.0 KiB保存在快照“旧” · 10月4日 04:00恢复",
    ]);
    const [link] = card.getAllByRole("link", { name: "下载这个版本的 计划.docx" });
    expect(link).toHaveAttribute("href", "/api/v1/snapshots/snapshot%3Anightly/entries/entry%3Aplan/content");
    await user.click(card.getByRole("button", { name: "显示全部 4 个版本" }));
    expect(card.getAllByRole("listitem")).toHaveLength(4);
    await user.click(card.getByRole("button", { name: "收起" }));
    await user.click(card.getAllByRole("button", { name: "恢复" })[2]);
    const dialog = within(screen.getByRole("dialog", { name: "恢复文件" }));
    await waitFor(() => expect(dialog.getByRole("button", { name: "恢复" })).toBeEnabled());
    await user.click(dialog.getByRole("button", { name: "恢复" }));
    await waitFor(() =>
      expect(sent).toEqual([
        { snapshotId: old.id, entryId: "entry:old", body: { parentId: liveDocs.id, name: "计划.docx" } },
      ]),
    );
    await user.click(screen.getByRole("button", { name: "清除" }));
    expect(field).toHaveValue("");
    expect(await screen.findByText("快照里的文件都还在")).toBeVisible();
  });

  it("searches for a changed term and does not show what the earlier one finds late", async () => {
    const late = deferred();
    serve({ matches: { [personal.id]: [match("先前.txt"), match("新的.txt")], [shared.id]: [match("先前的.txt")] } });
    let asked = 0;
    server.use(
      http.get("/api/v1/spaces/{spaceId}/snapshot-search", ({ params, query }) => {
        if (params.spaceId !== shared.id || query.get("q") !== "先前") return;
        asked++;
        return late.promise;
      }),
    );
    const { field } = await open("先前");
    expect(await screen.findByTitle("先前.txt")).toBeVisible();
    expect(asked).toBe(1);
    // In one step: an empty field between them would end the first search by itself.
    fireEvent.change(field, { target: { value: "新的" } });
    expect(screen.queryByTitle("先前.txt")).toBeNull();
    late.resolve();
    expect(await screen.findByText("找到 1 项")).toBeVisible();
    expect(screen.getByTitle("新的.txt")).toBeVisible();
  });

  it("ends when the session does", async () => {
    const reply = deferred();
    serve({ matches: { [personal.id]: [match("合同.pdf")] } });
    server.use(
      http.get("/api/v1/spaces/{spaceId}/snapshot-search", ({ params, response }) =>
        params.spaceId === shared.id
          ? reply.promise.then(() => response.untyped(refuse(401, "authentication_required")))
          : undefined,
      ),
    );
    await open("合同");
    expect(await screen.findByTitle("合同.pdf")).toBeVisible();
    reply.resolve();
    expect(await screen.findByText("登录已过期，请重新登录。")).toBeVisible();
    expect(screen.queryByTitle("合同.pdf")).toBeNull();
    expect(screen.queryByRole("button", { name: "重试查找" })).toBeNull();
  });
});

describe("a space that does not answer", () => {
  const search = {
    path: "/api/v1/spaces/{spaceId}/snapshot-search" as const,
    term: "合同",
    waiting: "正在查找…",
    retry: "重试查找",
    nothing: "没有找到“合同”",
    items: [match("合同.pdf"), match("合同副本.pdf")],
  };
  const removed = {
    path: "/api/v1/spaces/{spaceId}/removed-entries" as const,
    term: undefined,
    waiting: "正在比对快照与现在的空间…",
    retry: "重试比对",
    nothing: "快照里的文件都还在",
    items: [gone("合同.pdf"), gone("合同副本.pdf", manual)],
  };

  // serveFinds answers the personal space with items and the shared one with
  // answer, and records the spaces asked.
  function serveFinds(
    { path }: typeof search | typeof removed,
    items: object[],
    answer: () => Response | Promise<Response>,
  ) {
    serve();
    const asked: string[] = [];
    server.use(
      http.get(path, async ({ params, response }) => {
        asked.push(params.spaceId);
        return response.untyped(params.spaceId === personal.id ? listing(items) : await answer());
      }),
    );
    return asked;
  }

  it.each([
    ["search", search],
    ["comparison", removed],
  ])("does not hold back what the %s found in the other, and is asked again by itself", async (_, find) => {
    const reply = deferred<Response>();
    let answer = () => reply.promise;
    const asked = serveFinds(find, [find.items[0]], () => answer());
    const { user } = await open(find.term);
    const waiting = await screen.findByText(find.waiting);
    expect(waiting.nextElementSibling).toHaveTextContent("共享空间");
    const found = () => [...document.querySelectorAll("small[title]")].map((place) => place.getAttribute("title"));
    await waitFor(() => expect(found()).toEqual(["合同.pdf"]));
    reply.resolve(refuse(503));
    const again = await screen.findByRole("button", { name: find.retry });
    expect(found()).toEqual(["合同.pdf"]);
    answer = async () => listing([find.items[1]]);
    await user.click(again);
    await waitFor(() => expect(found()).toEqual(["合同.pdf", "合同副本.pdf"]));
    expect(screen.queryByRole("button", { name: find.retry })).toBeNull();
    expect(asked).toEqual([personal.id, shared.id, shared.id]);
  });

  const [unread, unseen] = ["在已查找的空间中没有找到“合同”", "已比对的空间没有最近删除或移走的项目"];
  it.each([
    ["a search it cannot answer now", search, refuse(503), unread, "共享空间暂时无法查找，结果中不含它的文件。", true],
    ["a search it refuses", search, refuse(403), unread, "共享空间当前不可读取，结果中不含它的文件。", false],
    [
      "a search cut short",
      search,
      listing([], true),
      "在已查找的快照中没有找到“合同”",
      "只查找了部分结果，不能据此判断未查找的快照。",
      false,
    ],
    [
      "a comparison it cannot make now",
      removed,
      refuse(423, "volume_unavailable"),
      unseen,
      "共享空间暂时无法比对，结果中不含它的项目。",
      true,
    ],
    ["a comparison it refuses", removed, refuse(404), unseen, "共享空间当前不可读取，结果中不含它的项目。", false],
    [
      "a comparison cut short",
      removed,
      listing([], true),
      "已比对的快照中没有最近删除或移走的项目",
      "只比对了较新的快照，更早的快照未纳入结果。",
      false,
    ],
  ])("is named beside an empty result: %s", async (_, find, answer, title, notice, temporary) => {
    let failing = true;
    serveFinds(find, [], () => (failing ? answer.clone() : listing()));
    const { user } = await open(find.term);
    expect(await screen.findByText(title)).toBeVisible();
    expect(screen.getByText(notice)).toBeVisible();
    expect(screen.queryByText(find.nothing)).toBeNull();
    const retry = screen.queryByRole("button", { name: find.retry });
    if (!temporary) return expect(retry).toBeNull();
    failing = false;
    await user.click(retry!);
    expect(await screen.findByText(find.nothing)).toBeVisible();
  });

  it("gives the reason when no other did either", async () => {
    serve();
    let failing = true;
    server.use(http.get(removed.path, ({ response }) => (failing ? response.untyped(refuse(503)) : undefined)));
    const { user } = await open();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "个人空间、共享空间暂时无法比对，结果中不含它的项目。 请求失败，请稍后重试",
    );
    failing = false;
    await user.click(screen.getByRole("button", { name: "重试比对" }));
    expect(await screen.findByText("快照里的文件都还在")).toBeVisible();
  });
});

it("says that there is nothing to search before the first snapshot", async () => {
  serve({ snapshots: [] });
  await open();
  expect(await screen.findByText("所有空间还没有快照")).toBeVisible();
});
