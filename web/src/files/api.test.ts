import { describe, expect, it } from "vitest";

import { entry, filesHandlers, folder, ownSpace } from "../test/handlers/files";
import { server } from "../test/server";
import { listEntries } from "./api";

describe("folder listings", () => {
  it("come with folders first, in the file manager's name order", async () => {
    const own = { spaceId: ownSpace.id };
    // The server's order: folders first, then names by code point.
    server.use(
      ...filesHandlers({
        entries: [
          folder("文档", own),
          folder("旅行照片", own),
          folder("第10集", own),
          folder("第2集", own),
          folder("视频", own),
          folder("音乐", own),
          entry("B.txt", own),
          entry("a.txt", own),
        ],
      }),
    );
    expect((await listEntries(ownSpace.id)).map((item) => item.name)).toEqual([
      "第2集",
      "第10集",
      "旅行照片",
      "视频",
      "文档",
      "音乐",
      "a.txt",
      "B.txt",
    ]);
  });
});
