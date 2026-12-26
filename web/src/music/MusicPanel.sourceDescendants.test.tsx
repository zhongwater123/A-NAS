import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse } from "msw";
import { expect, it } from "vitest";

import { setSession } from "../api/client";
import { deferred } from "../test/deferred";
import { session } from "../test/fixtures";
import { musicHandlers, musicStatus } from "../test/handlers/music";
import { sizedScrollers } from "../test/layout";
import { http, server } from "../test/server";
import { MusicPanel } from "./MusicPanel";
import { track } from "./testTracks";

sizedScrollers();

it.each([
  [true, true],
  [false, true],
  [true, false],
  [false, false],
])("only follows the original stable source (source remains %s, descendant %s)", async (remains, descendant) => {
  const id = "user:nested-source";
  localStorage.clear();
  setSession(session({ id, username: "fixture", role: "member" }, { csrfToken: "fixture" }));
  const source = { spaceId: "space:shared", spaceKind: "shared" as const, folderId: "folder:source", path: "Old" };
  const decoy = { ...source, folderId: "folder:replacement" };
  const song = track("file:original", { title: "Original Song", folder: descendant ? "Old/Child" : "Old" });
  const other = track("file:decoy", { title: "Decoy Song", folder: descendant ? "Old/Child" : "Old" });
  const result = remains ? [{ ...song, folder: descendant ? "Renamed/Child" : "Renamed" }, other] : [other];
  const sourcesResult = remains ? [{ ...source, path: "Renamed" }, decoy] : [decoy];
  const { promise: held, resolve: release } = deferred();
  const { promise: metadata, resolve: releaseMetadata } = deferred();
  let reads = 0,
    sourceReads = 0,
    scans = 0,
    writes = 0;
  server.use(...musicHandlers({ tracks: [song], sources: { custom: true, items: [source] } }));
  server.use(
    http.get("/api/v1/music/tracks", ({ response }) =>
      response(200).json(++reads === 1 ? { version: 1, items: [song] } : { version: 2, items: result }),
    ),
    http.get("/api/v1/music/sources", async ({ response }) => {
      if (++sourceReads === 1) return response(200).json({ custom: true, items: [source] });
      await metadata;
      return response(200).json({ custom: true, items: sourcesResult });
    }),
    http.post("/api/v1/music/library/scan", async ({ response }) => {
      scans++;
      await held;
      return response(202).json(musicStatus(result.length, { version: 2 }));
    }),
    http.put("/api/v1/music/sources", () => {
      writes++;
      return new HttpResponse(null, { status: 503 });
    }),
  );
  try {
    render(<MusicPanel userId={id} />);
    fireEvent.click(await screen.findByRole("button", { name: "文件夹" }));
    fireEvent.click(await screen.findByRole("button", { name: /Old.*1 首/ }));
    if (descendant) fireEvent.click(await screen.findByRole("button", { name: /Child.*1 首/ }));
    expect(await screen.findByText("Original Song")).toBeVisible();
    release();
    await waitFor(() => expect(sourceReads).toBe(2));
    await waitFor(() => expect(reads).toBe(2));
    expect(await screen.findByText(`${result.length} 首歌曲`)).toBeVisible();
    expect(await screen.findByText("正在读取音乐来源")).toBeVisible();
    expect(screen.queryByText("Decoy Song")).toBeNull();
    releaseMetadata();
    expect(await screen.findByText("音乐库已是最新")).toBeVisible();
    // Ensure the exact new catalog has settled, not merely a request starting.
    await waitFor(() => expect(reads).toBe(2));
    await waitFor(() => expect(screen.queryByText("Decoy Song")).toBeNull());
    if (remains) {
      expect(await screen.findByText("Original Song")).toBeVisible();
      expect(screen.queryByText("Decoy Song")).toBeNull();
      const crumbs = within(screen.getByRole("navigation", { name: "文件夹路径" }));
      fireEvent.click(crumbs.getByRole("button", { name: "Renamed" }));
      expect(await screen.findByRole("heading", { name: "Renamed" })).toBeVisible();
    } else {
      expect(await screen.findByText("文件夹里没有音乐")).toBeVisible();
      expect(screen.queryByText("Decoy Song")).toBeNull();
    }
    expect([scans, reads, writes]).toEqual([1, 2, 0]);
  } finally {
    release();
    releaseMetadata();
  }
});

it.each([
  [true, false],
  [false, false],
  [false, true],
])("waits for the matching catalog after source paths swap (failed %s, card %s)", async (failed, card) => {
  const id = "user:swapped-sources";
  localStorage.clear();
  setSession(session({ id, username: "fixture", role: "member" }, { csrfToken: "fixture" }));
  const source = { spaceId: "space:shared", spaceKind: "shared" as const, folderId: "folder:source", path: "Old" };
  const decoy = { ...source, folderId: "folder:replacement", path: "Renamed" };
  const song = track("file:original", { title: "Original Song", folder: "Old/Child" });
  const other = track("file:decoy", { title: "Decoy Song", folder: "Renamed/Child" });
  const whole = { spaceId: "space:private", spaceKind: "private" as const, path: "" };
  const privateSong = track("file:private", { title: "Private Song", spaceId: whole.spaceId });
  const next = [{ ...song, folder: "Renamed/Child" }, { ...other, folder: "Old/Child" }, privateSong];
  const { promise: held, resolve: releaseScan } = deferred();
  const { promise: catalog, resolve: releaseCatalog } = deferred();
  let reads = 0,
    sourceReads = 0,
    scans = 0,
    writes = 0;
  server.use(
    ...musicHandlers({ tracks: [song, other, privateSong], sources: { custom: true, items: [source, decoy, whole] } }),
  );
  server.use(
    http.get("/api/v1/music/tracks", async ({ response }) => {
      if (++reads === 1) return HttpResponse.json({ version: 1, items: [song, other, privateSong] });
      if (reads === 2) {
        await catalog;
        if (failed)
          return response.untyped(
            HttpResponse.json({ error: { code: "internal_error", message: "catalog unavailable" } }, { status: 503 }),
          );
      }
      return HttpResponse.json({ version: 2, items: next });
    }),
    http.get("/api/v1/music/sources", ({ response }) =>
      response(200).json({
        custom: true,
        items:
          ++sourceReads === 1
            ? [source, decoy, whole]
            : [{ ...source, path: "Renamed" }, { ...decoy, path: "Old" }, whole],
      }),
    ),
    http.post("/api/v1/music/library/scan", async ({ response }) => {
      scans++;
      await held;
      return response(202).json(musicStatus(3, { version: 2 }));
    }),
    http.put("/api/v1/music/sources", () => {
      writes++;
      return new HttpResponse(null, { status: 503 });
    }),
  );
  try {
    render(<MusicPanel userId={id} />);
    fireEvent.click(await screen.findByRole("button", { name: "文件夹" }));
    if (!card) {
      fireEvent.click(await screen.findByRole("button", { name: /Old.*1 首/ }));
      fireEvent.click(await screen.findByRole("button", { name: /Child.*1 首/ }));
      expect(await screen.findByText("Original Song")).toBeVisible();
    } else {
      expect(await screen.findByRole("button", { name: /Renamed.*1 首/ })).toBeEnabled();
    }
    releaseScan();
    await waitFor(() => expect(sourceReads).toBe(2));
    await waitFor(() => expect(reads).toBe(2));
    // Once the metadata is committed, neither stale location may be treated
    // as the original stable source until its catalog version is confirmed.
    await waitFor(() => expect(screen.queryByText("正在读取音乐来源")).not.toBeInTheDocument());
    if (card) {
      const pending = await screen.findByRole("button", { name: /Renamed.*正在读取更新后的歌曲/ });
      expect(pending).toBeDisabled();
      expect(pending).not.toHaveTextContent("1 首");
      expect(await screen.findByRole("button", { name: /个人空间.*1 首/ })).toBeEnabled();
    } else if (!failed) expect(screen.queryByText("Decoy Song")).not.toBeInTheDocument();
    releaseCatalog();
    if (failed) {
      expect(await screen.findByText("扫描已完成，暂未读取到最新歌曲")).toBeVisible();
      expect(screen.queryByText("Decoy Song")).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "重试读取歌曲" }));
    }
    if (card) {
      fireEvent.click(await screen.findByRole("button", { name: /Renamed.*1 首/ }));
      fireEvent.click(await screen.findByRole("button", { name: /Child.*1 首/ }));
    }
    expect(await screen.findByText("Original Song")).toBeVisible();
    expect(screen.queryByText("Decoy Song")).not.toBeInTheDocument();
    expect([scans, reads, sourceReads, writes]).toEqual([1, failed ? 3 : 2, 2, 0]);
    const crumbs = within(screen.getByRole("navigation", { name: "文件夹路径" }));
    expect(crumbs.getByRole("button", { name: "Renamed" })).toBeVisible();
  } finally {
    releaseScan();
    releaseCatalog();
  }
});
