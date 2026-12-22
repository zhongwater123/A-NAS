import { describe, expect, it } from "vitest";

import { backupHandlers } from "../test/handlers/backup";
import { http, server } from "../test/server";
import {
  listSnapshotEntries,
  listVerifiedFileVersions,
  listVersions,
  type SnapshotEntry,
  type SnapshotMatch,
  searchSnapshots,
} from "./api";

describe("snapshot listings", () => {
  it("come in the file manager's order", async () => {
    const held = (name: string, kind: SnapshotEntry["kind"] = "directory"): SnapshotEntry => ({
      id: `entry:${name}`,
      snapshotId: "snapshot:1",
      name,
      kind,
      sizeBytes: 0,
    });
    // The server's order: folders first, then names by code point.
    server.use(
      ...backupHandlers({
        snapshotEntries: [held("文档"), held("旅行照片"), held("第10集"), held("第2集"), held("a.txt", "file")],
      }),
    );
    expect((await listSnapshotEntries("snapshot:1")).map((entry) => entry.name)).toEqual([
      "第2集",
      "第10集",
      "旅行照片",
      "文档",
      "a.txt",
    ]);
  });
});

describe("live version receipts", () => {
  const live: SnapshotMatch = {
    path: "Archive/Renamed",
    name: "Renamed",
    kind: "directory",
    inSpace: true,
    versions: [],
  };

  it("keeps ID-based live location reads compatible with a renamed item, not actionable old history", async () => {
    server.use(http.get("/api/v1/files/{fileId}/versions", ({ response }) => response(200).json(live)));
    await expect(listVersions("file:1")).resolves.toEqual(live);
    await expect(listVerifiedFileVersions({ id: "file:1", name: "Old", kind: "directory" })).rejects.toMatchObject({
      code: "malformed_response",
    });
  });

  it("allows an out-of-space match as generic data, but not actionable history", async () => {
    server.use(
      http.get("/api/v1/files/{fileId}/versions", ({ response }) => response(200).json({ ...live, inSpace: false })),
    );
    await expect(listVersions("file:1")).resolves.toMatchObject({ inSpace: false });
    await expect(listVerifiedFileVersions({ id: "file:1", name: live.name, kind: live.kind })).rejects.toMatchObject({
      code: "malformed_response",
    });
  });

  const historical = {
    snapshotId: "snapshot:1",
    snapshotName: "Before",
    origin: "manual",
    createdAt: "2026-10-01T03:00:00Z",
    entryId: "entry:1",
    sizeBytes: 0,
    snapshots: 1,
    oldestAt: "2026-10-01T03:00:00Z",
  } as const;

  it("accepts complete historical directory versions, including optional fields absent", async () => {
    const complete = { ...live, versions: [historical] };
    server.use(http.get("/api/v1/files/{fileId}/versions", ({ response }) => response(200).json(complete)));
    await expect(listVersions("file:1")).resolves.toEqual(complete);
  });

  it.each([
    null,
    {},
    { ...historical, snapshots: 0 },
    { ...historical, createdAt: "not-a-date" },
    { ...historical, sizeBytes: -1 },
  ])("rejects a malformed history version before exposing the match (%j)", async (version) => {
    server.use(
      http.get("/api/v1/files/{fileId}/versions", ({ response }) =>
        response.untyped(Response.json({ ...live, versions: [version] })),
      ),
    );
    await expect(listVersions("file:1")).rejects.toMatchObject({ status: 200, code: "malformed_response" });
    await expect(listVerifiedFileVersions({ id: "file:1", name: live.name, kind: live.kind })).rejects.toMatchObject({
      status: 200,
      code: "malformed_response",
    });
  });

  it("does not accept a partial live location response", async () => {
    server.use(
      http.get("/api/v1/files/{fileId}/versions", ({ response }) =>
        response.untyped(Response.json(live, { status: 206 })),
      ),
    );
    await expect(listVersions("file:1")).rejects.toMatchObject({ status: 206, code: "malformed_response" });
  });
});

describe("snapshot search receipts", () => {
  it.each([false, true])("accepts an empty result with truncated=%s", async (truncated) => {
    server.use(
      http.get("/api/v1/spaces/{spaceId}/snapshot-search", ({ response }) =>
        response(200).json({ items: [], truncated }),
      ),
    );
    await expect(searchSnapshots("space:1", "合同")).resolves.toEqual({ items: [], truncated });
  });
});
