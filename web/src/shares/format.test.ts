import { expect, it } from "vitest";

import { memberShare } from "../test/handlers/shares";
import { parentPath, shareTitle, topLevel } from "./format";

it("recognizes top-level paths exactly as the existing parent-path rule", () => {
  // Include noncanonical strings only to preserve the helper's prior semantics.
  const paths = ["", "资料", "计划.txt", "资料/计划.txt", "/", "/leading", "//nested", "目录/", "目录//文件", "a/b/c"];
  const share = memberShare({
    entries: paths.map((path, i) => ({ path, id: String(i), size: 1, isDir: false })),
  });
  expect(topLevel(share)).toEqual(share.entries.filter((entry) => !parentPath(entry.path)));
  expect(topLevel(share).map((entry) => entry.path)).toEqual(["", "资料", "计划.txt", "/", "/leading"]);
});

it("reuses the supplied top-level entries without changing title or empty-state wording", () => {
  const share = memberShare({
    entries: [
      { id: "folder", path: "资料", isDir: true, size: 0 },
      { id: "file", path: "资料/计划.txt", isDir: false, size: 1 },
      { id: "other", path: "便条.txt", isDir: false, size: 1 },
    ],
  });
  expect(shareTitle(share, topLevel(share))).toBe(shareTitle(share));
  expect(shareTitle(share)).toBe("资料 等 2 项");
  const preparing = memberShare({ status: "preparing", entries: [] });
  expect(shareTitle(preparing, [])).toBe("正在准备文件…");
  expect(shareTitle({ ...preparing, status: "revoked" }, [])).toBe("没有发出的分享");
});
