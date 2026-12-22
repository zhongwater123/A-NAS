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
