import { describe, expect, it } from "vitest";

import { entry, filesHandlers, folder, sharedSpace } from "../test/handlers/files";
import { server } from "../test/server";
import { listEntries } from "./api";

describe("folder listings", () => {
  it("come with folders first, in the file manager's name order", async () => {
    // A file listed first, and 文档 before 旅行照片 by code point; by pinyin it
    // comes after. compareNames has its own tests for numbers and case.
    server.use(...filesHandlers({ entries: [entry("a.txt"), folder("文档"), folder("旅行照片")] }));
    expect((await listEntries(sharedSpace.id)).map((item) => item.name)).toEqual(["旅行照片", "文档", "a.txt"]);
  });
});
