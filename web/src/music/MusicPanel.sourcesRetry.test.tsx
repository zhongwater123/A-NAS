import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse } from "msw";
import { beforeEach, expect, it } from "vitest";

import { setSession } from "../api/client";
import type { FileEntry, Space } from "../api.generated";
import { deferred } from "../test/deferred";
import { session } from "../test/fixtures";
import { filesHandlers } from "../test/handlers/files";
import { musicHandlers, musicStatus } from "../test/handlers/music";
import { http, server } from "../test/server";
import { MusicPanel } from "./MusicPanel";
import { track } from "./testTracks";

const space: Space = {
  id: "space:a",
  kind: "private",
  name: "Personal",
  ownerUserId: "user:u1",
  createdAt: "2026-10-01T00:00:00Z",
};
const viewed: Space = {
  ...space,
  id: "space:other",
  ownerUserId: "user:u3",
  viewing: { grantId: "grant:1", expiresAt: "2026-10-11T00:00:00Z" },
};
const root: FileEntry = {
  id: "folder:root",
  spaceId: space.id,
  name: "唱片",
  kind: "directory",
  sizeBytes: 0,
  modifiedAt: "2026-10-01T00:00:00Z",
};
const child: FileEntry = { ...root, id: "folder:child", parentId: root.id, name: "现场" };
const song = track("file:a", { title: "测试歌曲" });
beforeEach(() => {
  setSession(
    session(
      { id: "user:u1", username: "u1", role: "member" },
      { csrfToken: "csrf", expiresAt: "2026-10-11T00:00:00Z" },
    ),
  );
  window.localStorage.clear();
});
const openSources = () =>
  waitFor(() => {
    // Opening-time source reads can settle after the navigation is visible.
    const mounted = screen.queryByRole("dialog", { name: "音乐文件夹" });
    if (mounted) return within(mounted);
    fireEvent.click(screen.getByRole("button", { name: "音乐文件夹" }));
    return within(screen.getByRole("dialog", { name: "音乐文件夹" }));
  });
it.each(["spaces", "entries", "wrong-space", "permission"] as const)(
  "recovers %s in place without saving or scanning",
  async (failure) => {
    let spaces = 0,
      roots = 0,
      deep = 0,
      saves = 0,
      scans = 0;
    server.use(...musicHandlers({ tracks: [song] }), ...filesHandlers());
    server.use(
      http.get("/api/v1/music/sources", ({ response }) =>
        response(200).json({
          custom: true,
          items: [{ spaceId: space.id, spaceKind: "private", folderId: "folder:saved", path: "原有" }],
        }),
      ),
      http.put("/api/v1/music/sources", ({ response }) => {
        saves++;
        return response(200).json({ custom: false, items: [] });
      }),
      http.post("/api/v1/music/library/scan", ({ response }) => {
        scans++;
        return response(202).json(musicStatus(1));
      }),
      http.get("/api/v1/spaces", ({ response }) => {
        spaces++;
        if (failure === "spaces" && spaces === 1) return new HttpResponse(null, { status: 503 });
        return response(200).json({ items: [space, viewed] });
      }),
      http.get("/api/v1/spaces/{spaceId}/entries", ({ params, query, response }) => {
        expect(params.spaceId).toBe(space.id);
        if (query.get("parentId") === root.id) {
          deep++;
          if (deep === 1) {
            if (failure === "entries") return new HttpResponse(null, { status: 503 });
            if (failure === "permission") return new HttpResponse(null, { status: 403 });
            if (failure === "wrong-space") return response(200).json({ items: [{ ...child, spaceId: viewed.id }] });
          }
          return response(200).json({ items: [child] });
        }
        roots++;
        return response(200).json({ items: [root] });
      }),
    );
    render(<MusicPanel userId="user:u1" />);
    await waitFor(() => expect(scans).toBe(1));
    const dialog = await openSources();
    expect(dialog.getByText("原有")).toBeTruthy();
    fireEvent.click(dialog.getByRole("button", { name: "添加文件夹" }));
    if (failure === "spaces") {
      expect(await dialog.findByText("无法读取空间")).toBeTruthy();
      expect(dialog.queryByRole("button", { name: "个人空间" })).toBeNull();
      fireEvent.click(dialog.getByRole("button", { name: "重试读取空间" }));
    }
    fireEvent.click(await dialog.findByRole("button", { name: "个人空间" }));
    fireEvent.click(await dialog.findByRole("button", { name: "唱片" }));
    if (failure !== "spaces") {
      expect(await dialog.findByText("无法读取文件夹")).toBeTruthy();
      expect(dialog.queryByRole("button", { name: "现场" })).toBeNull();
      if (failure === "permission") {
        expect(dialog.queryByText("个人空间 / 唱片")).toBeNull();
        expect(dialog.getByRole("button", { name: "选择" })).toBeDisabled();
      } else {
        expect(dialog.getByText("个人空间 / 唱片")).toBeTruthy();
        expect(dialog.getByRole("button", { name: "选择“唱片”" })).toBeDisabled();
      }
      fireEvent.click(dialog.getByRole("button", { name: "重试读取文件夹" }));
    }
    expect(await dialog.findByRole("button", { name: "现场" })).toBeTruthy();
    fireEvent.click(dialog.getByRole("button", { name: "选择“唱片”" }));
    expect(dialog.getByText("原有")).toBeTruthy();
    expect(dialog.getByText("唱片")).toBeTruthy();
    expect([spaces, roots, deep, saves, scans]).toEqual(failure === "spaces" ? [2, 1, 1, 0, 1] : [1, 1, 2, 0, 1]);
  },
);

it.each(["back", "close", "account"] as const)("aborts a failed folder's retried GET on %s", async (exit) => {
  const held = deferred();
  let deep = 0;
  let signal: AbortSignal | undefined;
  server.use(...musicHandlers({ tracks: [song] }), ...filesHandlers({ spaces: [space], entries: [root] }));
  server.use(
    http.get("/api/v1/spaces/{spaceId}/entries", async ({ query, request, response }) => {
      if (query.get("parentId") !== root.id) return response(200).json({ items: [root] });
      if (++deep === 1) return new HttpResponse(null, { status: 503 });
      signal = request.signal;
      await held.promise;
      return response(200).json({ items: [child] });
    }),
  );
  const { rerender } = render(<MusicPanel userId="user:u1" />);
  const dialog = await openSources();
  fireEvent.click(dialog.getByRole("radio", { name: /只整理指定的文件夹/ }));
  fireEvent.click(dialog.getByRole("button", { name: "添加文件夹" }));
  fireEvent.click(await dialog.findByRole("button", { name: "个人空间" }));
  fireEvent.click(await dialog.findByRole("button", { name: "唱片" }));
  try {
    fireEvent.click(await dialog.findByRole("button", { name: "重试读取文件夹" }));
    await waitFor(() => expect(signal).toBeDefined());
    if (exit === "account") {
      setSession(
        session(
          { id: "user:u2", username: "u2", role: "member" },
          { csrfToken: "csrf2", expiresAt: "2026-10-11T00:00:00Z" },
        ),
      );
      rerender(<MusicPanel userId="user:u2" />);
    } else {
      fireEvent.click(dialog.getByRole("button", { name: exit === "back" ? "返回" : "关闭" }));
    }
    await waitFor(() => expect(signal?.aborted).toBe(true));
    held.resolve();
    if (exit === "back") expect(await dialog.findByRole("button", { name: "唱片" })).toBeTruthy();
    else expect(screen.queryByRole("dialog", { name: "音乐文件夹" })).toBeNull();
    expect(dialog.queryByRole("button", { name: "现场" })).toBeNull();
    expect(deep).toBe(2);
  } finally {
    held.resolve();
  }
});

it("refreshes an already selected source by stable folder ID after renaming", async () => {
  server.use(...musicHandlers({ tracks: [song] }), ...filesHandlers());
  server.use(
    http.get("/api/v1/music/sources", ({ response }) =>
      response(200).json({
        custom: true,
        items: [{ spaceId: space.id, spaceKind: "private", folderId: root.id, path: "改名前" }],
      }),
    ),
    http.get("/api/v1/spaces", ({ response }) => response(200).json({ items: [space] })),
    http.get("/api/v1/spaces/{spaceId}/entries", ({ query, response }) =>
      response(200).json({ items: query.get("parentId") === root.id ? [] : [root] }),
    ),
  );
  render(<MusicPanel userId="user:u1" />);
  const dialog = await openSources();
  expect(dialog.getByText("改名前")).toBeVisible();
  fireEvent.click(dialog.getByRole("button", { name: "添加文件夹" }));
  fireEvent.click(await dialog.findByRole("button", { name: "个人空间" }));
  fireEvent.click(await dialog.findByRole("button", { name: "唱片" }));
  const choose = dialog.getByRole("button", { name: "选择“唱片”" });
  await waitFor(() => expect(choose).toBeEnabled());
  fireEvent.click(choose);
  expect(dialog.getByText("唱片")).toBeVisible();
  expect(dialog.queryByText("改名前")).not.toBeInTheDocument();
  expect(dialog.getAllByRole("button", { name: "移除文件夹" })).toHaveLength(1);
});
