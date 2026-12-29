import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse } from "msw";
import { describe, expect, it, vi } from "vitest";

import { announceRestored } from "../files/changes";
import {
  familyShot,
  folder,
  hoursAgo,
  manual,
  nightly,
  openCenter,
  personal,
  plan,
  serve,
  shared,
} from "../test/backupCenter";
import { deferred } from "../test/deferred";
import { schedule } from "../test/handlers/backup";
import { apiError, http, server } from "../test/server";
import type { Snapshot, SnapshotEntry } from "./api";

const lists = "/api/v1/spaces/{spaceId}/snapshots";
const plans = "/api/v1/spaces/{spaceId}/snapshot-schedule";
const refuse = (status: number, code: string) => HttpResponse.json(apiError(code), { status });
const browser = async (name = nightly.name) => within(await screen.findByRole("region", { name: `快照 ${name}` }));
const held = (name: string, more: Partial<SnapshotEntry> = {}): SnapshotEntry => ({
  id: `entry:${name}`,
  snapshotId: nightly.id,
  name,
  kind: "file",
  sizeBytes: 12,
  ...more,
});

describe("the snapshots of a space", () => {
  it("are listed by day with what changed in each, and one chosen is shown", async () => {
    const older = { ...manual, id: "snapshot:older", name: "更早", createdAt: hoursAgo(31), sizeBytes: 3072 };
    serve({ snapshots: [nightly, manual, older, familyShot] });
    const { user } = await openCenter("快照");
    const list = await screen.findByRole("listbox", { name: "快照列表" });
    expect(list).toHaveTextContent(
      "今天1 份09:00定时快照3 个文件 · 3.0 MiB+1 个文件" +
        "昨天2 份06:00交付前2 个文件 · 2.0 KiB−1.0 KiB手动05:00更早2 个文件 · 3.0 KiB手动",
    );
    expect((await browser()).getByText(/^今天 09:00/)).toHaveTextContent("今天 09:00 · 定时 · 3 个文件 · 3.0 MiB");
    await user.click(within(list).getByRole("option", { name: /交付前/ }));
    const chosen = await browser(manual.name);
    expect(await chosen.findByText("这份快照里没有文件")).toBeVisible();
    // A manual snapshot is kept already.
    expect(chosen.queryByRole("button", { name: "长期保留" })).toBeNull();
    await user.click(screen.getByRole("radio", { name: "共享空间" }));
    expect((await browser(familyShot.name)).getByRole("button", { name: "删除" })).toBeEnabled();
  });

  it("start with a first one or a schedule when there are none", async () => {
    serve({ snapshots: [] });
    const { user, nav } = await openCenter("快照");
    expect(await screen.findByText("个人空间还没有快照")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "创建第一份快照" }));
    await user.click(within(screen.getByRole("dialog", { name: "创建快照" })).getByRole("button", { name: "取消" }));
    await user.click(screen.getByRole("button", { name: "设置定时快照" }));
    expect(nav.getByRole("button", { name: "定时快照" })).toHaveAttribute("aria-current", "page");
  });

  it("are not a member's to create, keep or delete in the shared space", async () => {
    const night: Snapshot = { ...nightly, id: "snapshot:shared", spaceId: shared.id };
    serve({ snapshots: [night], schedules: [schedule(personal), schedule(shared, { canManage: false })] });
    const { user } = await openCenter("快照", { isAdmin: false });
    await user.click(await screen.findByRole("radio", { name: "共享空间" }));
    const opened = await browser();
    expect(opened.getByRole("button", { name: "全部恢复" })).toBeEnabled();
    expect(opened.queryByRole("button", { name: "长期保留" })).toBeNull();
    expect(opened.queryByRole("button", { name: "删除" })).toBeNull();
    const create = screen.getByRole("button", { name: "创建快照" });
    expect(create).toBeDisabled();
    expect(create).toHaveAttribute("title", "共享空间的快照由管理员创建");
  });

  it.each([
    [423, "volume_unavailable", "数据卷当前不可用，恢复后才能浏览快照。", false],
    [503, "request_failed", "请求失败，请稍后重试", true],
  ])("give way to why they cannot be read (%i) until a refresh finds them", async (status, code, why, usable) => {
    let failing = true;
    serve();
    server.use(http.get(lists, ({ response }) => (failing ? response.untyped(refuse(status, code)) : undefined)));
    const { user } = await openCenter("快照");
    expect(await screen.findByText(why)).toBeVisible();
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(screen.queryByText(/还没有快照|正在读取快照/)).toBeNull();
    const create = screen.getByRole("button", { name: "创建快照" });
    if (usable) expect(create).toBeEnabled();
    else expect(create).toBeDisabled();
    failing = false;
    await user.click(screen.getByRole("button", { name: "刷新快照" }));
    expect(await screen.findByRole("option", { name: /交付前/ })).toBeEnabled();
    failing = true;
    await user.click(screen.getByRole("button", { name: "刷新快照" }));
    expect(await screen.findByText(why)).toBeVisible();
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("stay listed, but out of use, when reading them and the schedule takes over 30 seconds", async () => {
    serve();
    const { go } = await openCenter("快照");
    await browser();
    const never = deferred();
    server.use(
      http.get(lists, () => never.promise),
      http.get(plans, () => never.promise),
    );
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      fireEvent.click(screen.getByRole("button", { name: "刷新快照" }));
      await act(() => vi.advanceTimersByTimeAsync(30_100));
    } finally {
      vi.useRealTimers();
      never.resolve();
    }
    expect(await screen.findByText("读取超时。仍显示上次读取的快照列表。")).toBeVisible();
    expect(screen.getByRole("option", { name: /交付前/ })).toBeDisabled();
    expect(screen.queryByRole("region", { name: /^快照 / })).toBeNull();
    await go("定时快照");
    expect(screen.getByText("无法读取个人空间的定时快照设置。读取超时。下方仍显示上次读取的设置。")).toBeVisible();
  });
});

describe("what a snapshot holds", () => {
  it("is browsed in the file manager's order, downloaded and restored folder by folder", async () => {
    const inside = held("归档", { kind: "directory", sizeBytes: 0, parentId: folder.id });
    const episodes = ["第10集", "第2集"].map((name) => held(name, { kind: "directory" }));
    // The server's order: folders first, then names by code point.
    serve({ snapshotEntries: [folder, ...episodes, held("a.txt"), inside, plan] });
    const { user } = await openCenter("快照");
    const opened = await browser();
    await opened.findByRole("button", { name: "文档" });
    const names = () => opened.getAllByRole("row").map((row) => row.firstElementChild?.textContent);
    expect(names()).toEqual(["名称", "第2集", "第10集", "文档", "a.txt"]);

    await user.click(opened.getByRole("button", { name: "文档" }));
    const file = await opened.findByRole("row", { name: /计划\.docx/ });
    expect(file).toHaveTextContent("计划.docx10月10日 20:002.0 KiB恢复");
    const link = within(file).getByRole("link", { name: "下载 计划.docx" });
    expect(link).toHaveAttribute("href", "/api/v1/snapshots/snapshot%3Anightly/entries/entry%3Aplan/content");
    expect(link).toHaveAttribute("download", "计划.docx");

    await user.click(opened.getByRole("button", { name: "归档" }));
    expect(await opened.findByText("这个文件夹是空的")).toBeVisible();
    await user.click(opened.getByRole("button", { name: "恢复此文件夹" }));
    const dialog = within(screen.getByRole("dialog", { name: "恢复文件夹" }));
    expect(dialog.getByRole("textbox", { name: "恢复后的名称" })).toHaveValue("归档");
    expect(await dialog.findByText("个人空间 / 文档")).toBeVisible();
    await user.click(dialog.getByRole("button", { name: "取消" }));

    const place = within(opened.getByRole("navigation", { name: "快照中的位置" }));
    await user.click(place.getByRole("button", { name: "文档" }));
    expect(await opened.findByText("计划.docx")).toBeVisible();
    await user.click(place.getByRole("button", { name: "个人空间" }));
    expect(await opened.findByText("a.txt")).toBeVisible();
  });

  it("is restored with Enter without also opening the folder's row, which Enter opens", async () => {
    serve();
    const { user } = await openCenter("快照");
    const opened = await browser();
    (await opened.findByRole("button", { name: "恢复 文档" })).focus();
    await user.keyboard("{Enter}");
    const dialog = within(screen.getByRole("dialog", { name: "恢复文件夹" }));
    expect(opened.queryByText("计划.docx")).toBeNull();
    expect(opened.getByRole("button", { name: "全部恢复" })).toBeVisible();
    await user.click(dialog.getByRole("button", { name: "取消" }));
    opened.getByRole("row", { name: /文档/ }).focus();
    await user.keyboard("{Enter}");
    expect(await opened.findByText("计划.docx")).toBeVisible();
  });

  it("is read again in place after a folder could not be read", async () => {
    let failing = true;
    serve();
    server.use(
      http.get("/api/v1/snapshots/{snapshotId}/entries", ({ query, response }) =>
        failing && query.get("parentId") ? response.untyped(refuse(503, "request_failed")) : undefined,
      ),
    );
    const { user } = await openCenter("快照");
    const opened = await browser();
    await user.click(await opened.findByRole("button", { name: "文档" }));
    expect(await opened.findByRole("alert")).toHaveTextContent("请求失败，请稍后重试");
    failing = false;
    await user.click(opened.getByRole("button", { name: "重试读取" }));
    expect(await opened.findByRole("button", { name: "恢复 计划.docx" })).toBeEnabled();
    expect(opened.queryByRole("alert")).toBeNull();
  });
});

describe("how a snapshot differs from now", () => {
  const removed = held("照片.jpg", { change: "removed" });
  const modified = held("清单.txt", { change: "modified" });
  const same = held("说明.txt");
  const rows = [{ ...folder, change: "inside" as const }, removed, modified, same];
  const differing = () => screen.getByRole("radio", { name: /^与现在不同/ });

  it("is marked, summed up and shown by itself", async () => {
    serve({ snapshotEntries: [...rows, plan] });
    const { user } = await openCenter("快照");
    const opened = await browser();
    expect(await opened.findByText("内有变化")).toBeVisible();
    expect(opened.getByRole("row", { name: /照片\.jpg/ })).toHaveTextContent("已不在空间中");
    expect(opened.getByRole("row", { name: /清单\.txt/ })).toHaveTextContent("已修改");
    expect(opened.getByText(/^与现在的个人空间相比/)).toHaveTextContent(
      "与现在的个人空间相比，这里1 项已不在空间中，2 项有改动",
    );
    await user.click(opened.getByRole("button", { name: "只看这些" }));
    expect(differing()).toBeChecked();
    expect(differing()).toHaveTextContent("与现在不同3");
    expect(opened.queryByText("说明.txt")).toBeNull();
    await user.click(opened.getByRole("button", { name: "文档" }));
    expect(await opened.findByText("这一层与现在的空间相同")).toBeVisible();
  });

  // restoredWhile lets the comparison made after a restore answer as given.
  async function restoredWhile(answer: () => Response | undefined) {
    const reply = deferred();
    serve({ snapshotEntries: [...rows] });
    const center = await openCenter("快照");
    const opened = await browser();
    await opened.findByText("已不在空间中");
    server.use(
      http.get("/api/v1/snapshots/{snapshotId}/entries", ({ response }) =>
        reply.promise.then(() => {
          const given = answer();
          return given && response.untyped(given);
        }),
      ),
    );
    act(() => announceRestored(personal.id));
    // What was compared before the restore says nothing about the space now.
    expect(opened.getByText("正在比对快照与现在的空间…")).toBeVisible();
    expect(opened.queryByText("已不在空间中")).toBeNull();
    expect(opened.getByRole("button", { name: "恢复 照片.jpg" })).toBeEnabled();
    await center.user.click(differing());
    expect(opened.getByText("正在读取…")).toBeVisible();
    expect(opened.queryByText("这一层与现在的空间相同")).toBeNull();
    reply.resolve();
    return { ...center, opened };
  }

  it("is compared again after a restore", async () => {
    const { opened } = await restoredWhile(() => HttpResponse.json({ items: [same, held("照片.jpg")] }));
    expect(await opened.findByText("这一层与现在的空间相同")).toBeVisible();
  });

  it("can be compared again after that failed", async () => {
    let failing = true;
    const { user, opened } = await restoredWhile(() => (failing ? HttpResponse.error() : undefined));
    expect(await opened.findByRole("alert")).toHaveTextContent(
      "未能比对快照与现在的空间。网络连接中断，请检查网络后重试",
    );
    expect(opened.queryByText("这一层与现在的空间相同")).toBeNull();
    await user.click(opened.getByRole("radio", { name: "全部" }));
    expect(opened.getByText("照片.jpg")).toBeVisible();
    expect(opened.queryByText("已不在空间中")).toBeNull();
    failing = false;
    await user.click(opened.getByRole("button", { name: "重试读取" }));
    expect(await opened.findByText("已不在空间中")).toBeVisible();
  });

  it("is not offered to be read again once the snapshot is gone", async () => {
    const { user, opened } = await restoredWhile(() => refuse(404, "not_found"));
    expect(await opened.findByRole("alert")).toHaveTextContent("快照或文件已不存在，请刷新后重试");
    expect(opened.queryByRole("button", { name: "重试读取" })).toBeNull();
    await user.click(opened.getByRole("radio", { name: "全部" }));
    expect(opened.queryByRole("button", { name: "恢复 照片.jpg" })).toBeNull();
  });
});

describe("keeping and deleting a snapshot", () => {
  type Action = "keep" | "delete";
  const kept: Snapshot = { ...nightly, origin: "manual" };
  const lookAtTheList = "没有收到 NAS 的答复，请核对列表";
  const texts = { keep: "已保留这份快照，它不会再被定时清理", delete: `已删除快照“${nightly.name}”` };

  // open shows nightly and answers its writes with answer. list is what the
  // space's snapshots are after a write; undefined is a reading that fails.
  async function open(answer: () => Response | Promise<Response>, list: () => Snapshot[] | undefined) {
    serve({ snapshots: [nightly, familyShot] });
    const sent: string[] = [];
    const write = async (action: Action, id: string) => {
      sent.push(`${action} ${id}`);
      return answer();
    };
    server.use(
      http.post("/api/v1/snapshots/{snapshotId}/keep", async ({ params, response }) =>
        response.untyped(await write("keep", params.snapshotId)),
      ),
      http.delete("/api/v1/snapshots/{snapshotId}", async ({ params, response }) =>
        response.untyped(await write("delete", params.snapshotId)),
      ),
      http.get(lists, ({ params, response }) => {
        if (!sent.length || params.spaceId !== personal.id) return;
        const items = list();
        return items ? response(200).json({ items }) : response.untyped(refuse(503, "request_failed"));
      }),
    );
    const center = await openCenter("快照");
    const send = async (action: Action) => {
      const name = action === "keep" ? "长期保留" : "删除";
      const button = (await browser()).getByRole("button", { name });
      await waitFor(() => expect(button).toBeEnabled());
      await center.user.click(button);
      if (action === "keep") return;
      const confirm = within(screen.getByRole("dialog", { name: "删除这份快照？" }));
      expect(confirm.getByText(/^“定时快照 2026-10-12 03:00”会被永久删除/)).toBeVisible();
      await center.user.click(confirm.getByRole("button", { name: "删除快照" }));
    };
    return { ...center, send, sent };
  }

  it("keeps it busy, on another page too, until the list was read again", async () => {
    const reply = deferred();
    const { go, send, sent } = await open(
      () => reply.promise.then(() => HttpResponse.json(kept)),
      () => [kept, manual],
    );
    await send("keep");
    await go("概览");
    await go("快照");
    expect((await browser()).getByRole("button", { name: "长期保留" })).toBeDisabled();
    reply.resolve();
    expect(await screen.findByText(texts.keep)).toBeVisible();
    const current = await browser();
    await waitFor(() => expect(current.queryByRole("button", { name: "长期保留" })).toBeNull());
    expect(current.getByRole("button", { name: "删除" })).toBeEnabled();
    expect(sent).toEqual([`keep ${nightly.id}`]);
  });

  it.each([
    ["a 204", () => new Response(null, { status: 204 })],
    ["a 404", () => refuse(404, "not_found")],
  ])("takes %s for a deletion, in the overview as well", async (_, answer) => {
    const { go, send, sent } = await open(answer, () => []);
    await send("delete");
    expect(await screen.findByText(texts.delete)).toBeVisible();
    expect(await screen.findByText("个人空间还没有快照")).toBeVisible();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(sent).toEqual([`delete ${nightly.id}`]);
    await go("概览");
    expect(within(screen.getByRole("region", { name: "保护状态" })).getByText("共 1 份快照")).toBeVisible();
  });

  it.each<[Action, string, () => Response, string]>([
    ["keep", "a 403", () => refuse(403, "forbidden"), "没有权限执行这项操作"],
    ["delete", "a 423", () => refuse(423, "volume_unavailable"), "数据卷当前不可用，请检查存储状态后重试"],
    ["delete", "a lost connection", () => HttpResponse.error(), lookAtTheList],
    ["delete", "an unexpected 200", () => HttpResponse.json({}), lookAtTheList],
    ["keep", "an incomplete 200", () => HttpResponse.json({ ...kept, createdAt: undefined }), lookAtTheList],
    ["keep", "a 200 that is still scheduled", () => HttpResponse.json(nightly), lookAtTheList],
  ])("does not say it could %s after %s and leaves the next try to the member", async (action, _, answer, text) => {
    const { send, sent } = await open(answer, () => [nightly, manual]);
    await send(action);
    expect(await screen.findByRole("alert")).toHaveTextContent(text);
    expect(screen.queryByText(texts[action])).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(sent).toHaveLength(1);
    await send(action);
    await waitFor(() => expect(sent).toHaveLength(2));
  });

  it("offers to read the list that did not come after a lost answer", async () => {
    let list: Snapshot[] | undefined;
    const { user, send, sent } = await open(
      () => HttpResponse.error(),
      () => list,
    );
    await send("delete");
    expect(await screen.findByText("没有收到 NAS 的答复，列表也没有更新")).toBeVisible();
    list = [manual];
    await user.click(screen.getByRole("button", { name: "重新读取" }));
    expect(await screen.findByRole("region", { name: `快照 ${manual.name}` })).toBeVisible();
    expect(sent).toHaveLength(1);
  });
});
