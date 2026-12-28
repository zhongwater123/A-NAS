import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type RequestHandler, http as rawHttp } from "msw";
import { expect, it } from "vitest";

import { deferred } from "../test/deferred";
import { filesHandlers, folder, ownSpace, space } from "../test/handlers/files";
import { musicStatus } from "../test/handlers/music";
import { http, server } from "../test/server";
import type { MusicSources } from "./api";
import {
  failsOnce,
  failure,
  goTo,
  library,
  openMusic,
  playerBar,
  press,
  rowOf,
  setupMusicPanel,
} from "./testMusicPanel";
import { track } from "./testTracks";

const { played } = setupMusicPanel();

const records = folder("唱片", { spaceId: ownSpace.id });
const live = folder("现场", { spaceId: ownSpace.id, parentId: records.id });
const viewed = space("space:other", {
  kind: "private",
  viewing: { grantId: "grant:1", expiresAt: "2026-10-11T00:00:00Z" },
});
const everything: MusicSources = { custom: false, items: [] };
const source = (folderId: string, path: string) => ({
  spaceId: ownSpace.id,
  spaceKind: "private" as const,
  folderId,
  path,
});
const only = (path: string): MusicSources => ({ custom: true, items: [source(records.id, path)] });
const newSong = track("file:new", { title: "新目录的歌曲" });

// openSources shows the dialog to a member whose own space holds 唱片 and, in it, 现场.
async function openSources(sources: MusicSources, ...handlers: RequestHandler[]) {
  await openMusic({ sources }, ...handlers, ...filesHandlers({ spaces: [ownSpace, viewed], entries: [records, live] }));
  const opener = screen.getByRole("button", { name: "音乐文件夹" });
  const dialog = await waitFor(() => {
    opener.focus();
    fireEvent.click(opener);
    return screen.getByRole("dialog", { name: "音乐文件夹" });
  });
  return { opener, dialog: within(dialog) };
}

it("keeps to the chosen folder: saves it, scans it and shows only its songs", async () => {
  const saving = deferred();
  const sent: unknown[] = [];
  let found = { version: 1, items: library };
  let readable = true;
  const { dialog } = await openSources(
    everything,
    http.get("/api/v1/music/tracks", ({ response }) => (readable ? response(200).json(found) : failure(503))),
    http.post("/api/v1/music/library/scan", ({ response }) => {
      sent.push("scan");
      return response(202).json(musicStatus(found.items.length, { version: found.version }));
    }),
    http.put("/api/v1/music/sources", async ({ request, response }) => {
      sent.push(await request.json());
      await saving.promise;
      found = { version: 2, items: [newSong] };
      readable = false;
      return response(200).json(only("唱片"));
    }),
  );
  fireEvent.doubleClick(rowOf("晴天"));
  fireEvent.click(dialog.getByRole("radio", { name: /只整理指定的文件夹/ }));
  expect(dialog.getByRole("button", { name: "保存并重新整理" })).toBeDisabled();
  await press(dialog, "添加文件夹");
  expect(await dialog.findAllByRole("button", { name: "个人空间" })).toHaveLength(1);
  await press(dialog, "个人空间", "唱片", "现场", "返回", "选择“唱片”");
  expect(dialog.getByText("个人空间 / 唱片")).toBeVisible();
  await press(dialog, "保存并重新整理");
  for (const name of ["关闭", "取消"]) expect(dialog.getByRole("button", { name })).toBeDisabled();

  saving.resolve();
  expect(await screen.findByText("已保存音乐文件夹，暂未读取到新列表")).toBeVisible();
  expect(screen.queryByRole("dialog", { name: "音乐文件夹" })).toBeNull();
  expect(screen.queryByRole("row")).toBeNull();
  await press(playerBar(), "下一首");
  expect(played).toEqual([expect.stringContaining("file%3Aa1/stream")]);
  readable = true;
  await press(screen, "重试读取歌曲");
  expect(await screen.findByText(newSong.title)).toBeVisible();
  expect(sent).toEqual(["scan", { custom: true, items: [{ spaceId: ownSpace.id, folderId: records.id }] }, "scan"]);
});

it("says why the NAS refused the folders and lets them be saved again", async () => {
  let sent: unknown;
  const { dialog } = await openSources(
    only("唱片"),
    http.put("/api/v1/music/sources", async ({ request }) => {
      sent = await request.json();
      return failure(422, "validation_failed");
    }),
  );
  fireEvent.click(dialog.getByRole("radio", { name: /个人空间和共享空间/ }));
  await press(dialog, "保存并重新整理");
  expect(await dialog.findByText("填写的内容不符合要求")).toBeVisible();
  expect(sent).toEqual({ custom: false, items: [] });
  expect(dialog.getByRole("button", { name: "保存并重新整理" })).toBeEnabled();
});

it.each([
  { saved: true, says: "当前设置与草稿一致。无法确认上一次保存结果。", shows: newSong.title },
  { saved: false, says: "当前设置与草稿不同。无法确认上一次保存结果。", shows: "晴天" },
])("reads the current folders after a save without an answer, which it never repeats (saved: $saved)", async (row) => {
  let current = { custom: true, items: [source(records.id, "唱片"), source(live.id, "唱片/现场")] };
  let found = { version: 1, items: library };
  let saves = 0;
  const { dialog } = await openSources(
    current,
    http.get("/api/v1/music/sources", ({ response }) => response(200).json(current)),
    http.get("/api/v1/music/tracks", ({ response }) => response(200).json(found)),
    http.put("/api/v1/music/sources", () => {
      saves++;
      if (row.saved) {
        current = { custom: true, items: [source(records.id, "唱片")] };
        found = { version: 2, items: [newSong] };
      }
      server.use(failsOnce("sources"));
      return failure(500, "internal_error");
    }),
  );
  fireEvent.click(dialog.getAllByRole("button", { name: "移除文件夹" })[1]);
  await press(dialog, "保存并重新整理");
  expect(await dialog.findByText("无法确认保存结果。可以读取当前设置。")).toBeVisible();
  await press(dialog, "读取当前设置");
  expect(await dialog.findByText("暂未读取到当前设置，可以再读取一次。")).toBeVisible();
  await press(dialog, "读取当前设置");
  expect(await dialog.findByText(row.says)).toBeVisible();
  expect(dialog.getByRole("button", { name: "保存并重新整理" })).toBeDisabled();
  await press(dialog, "关闭");
  expect(await screen.findByText(row.shows)).toBeVisible();
  if (row.saved) expect(screen.queryByText("晴天")).toBeNull();
  expect(saves).toBe(1);
});

it("offers to read the spaces again when they could not be read", async () => {
  const { dialog } = await openSources(only("旧目录"));
  server.use(rawHttp.get("*/api/v1/spaces", () => failure(503), { once: true }));
  await press(dialog, "添加文件夹");
  expect(await dialog.findByText("无法读取空间")).toBeVisible();
  await press(dialog, "重试读取空间");
  expect(await dialog.findByRole("button", { name: "个人空间" })).toBeVisible();
});

const elsewhere = { items: [{ ...live, spaceId: viewed.id }] };
it.each([
  { answer: "503", reply: () => failure(503), path: "个人空间 / 唱片" },
  { answer: "403", reply: () => failure(403), path: "选择位置" },
  { answer: "the folders of another space", reply: () => Response.json(elsewhere), path: "个人空间 / 唱片" },
])("chooses no folder that answers $answer, titled “$path”, until it can be read", async ({ reply, path }) => {
  const { dialog } = await openSources(only("旧目录"));
  await press(dialog, "添加文件夹", "个人空间");
  await dialog.findByRole("button", { name: "唱片" });
  server.use(rawHttp.get("*/api/v1/spaces/:spaceId/entries", reply, { once: true }));
  await press(dialog, "唱片");
  expect(await dialog.findByText("无法读取文件夹")).toBeVisible();
  expect(dialog.getByText(path)).toBeVisible();
  expect(dialog.getByRole("button", { name: /^选择/ })).toBeDisabled();
  await press(dialog, "重试读取文件夹");
  expect(await dialog.findByRole("button", { name: "现场" })).toBeVisible();
  expect(dialog.getByRole("button", { name: "选择“唱片”" })).toBeEnabled();
});

it("shows a chosen folder once, under its new name, when it is picked again", async () => {
  const { dialog } = await openSources(only("改名前"));
  expect(dialog.getByText("改名前")).toBeVisible();
  await press(dialog, "添加文件夹", "个人空间", "唱片", "选择“唱片”");
  expect(dialog.getByText("唱片")).toBeVisible();
  expect(dialog.getAllByRole("button", { name: "移除文件夹" })).toHaveLength(1);
});

it("goes back from the folder picker on Escape, and from the dialog to the button that opened it", async () => {
  const user = userEvent.setup();
  const { opener, dialog } = await openSources(everything);
  await user.click(dialog.getByRole("radio", { name: /只整理指定的文件夹/ }));
  await user.click(dialog.getByRole("button", { name: "添加文件夹" }));
  expect(dialog.getByRole("button", { name: "返回" })).toHaveFocus();
  await user.keyboard("{Escape}");
  expect(dialog.getByRole("radio", { name: /只整理指定的文件夹/ })).toBeChecked();
  expect(dialog.getByRole("button", { name: "添加文件夹" })).toHaveFocus();
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog", { name: "音乐文件夹" })).toBeNull();
  expect(opener).toHaveFocus();
});

it("follows a music folder that was renamed before the scan", async () => {
  const scanning = deferred();
  const moved = track("file:moved", { title: "原来的曲目", spaceId: ownSpace.id, folder: "Old" });
  let version = 1;
  let path = "Old";
  await openMusic(
    { tracks: [moved] },
    http.get("/api/v1/music/sources", ({ response }) => response(200).json(only(path))),
    http.get("/api/v1/music/tracks", ({ response }) =>
      response(200).json({ version, items: [{ ...moved, folder: path }] }),
    ),
    http.post("/api/v1/music/library/scan", async ({ response }) => {
      await scanning.promise;
      version = 2;
      path = "Renamed";
      server.use(failsOnce("sources"));
      return response(202).json(musicStatus(1, { version }));
    }),
  );
  await goTo("文件夹");
  fireEvent.click(await screen.findByRole("button", { name: /Old.*1 首/ }));
  expect(await screen.findByRole("heading", { name: "Old" })).toBeVisible();
  scanning.resolve();
  await press(screen, "重试读取音乐来源");
  expect(await screen.findByRole("heading", { name: "Renamed" })).toBeVisible();
  expect(await screen.findByText(moved.title)).toBeVisible();
});
