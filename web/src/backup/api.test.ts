import { describe, expect, it } from "vitest";

import { backupHandlers } from "../test/handlers/backup";
import { server } from "../test/server";
import { listSnapshotEntries, type SnapshotEntry } from "./api";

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
