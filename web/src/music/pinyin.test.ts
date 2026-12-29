import { expect, it } from "vitest";

import { searchEntries, searchSettings } from "../settings/search";
import { loadPinyin } from "./pinyin";

// 磁盘 is ci·pan and 成员账号 ends in zh·ang·hao: a query may not start inside a syllable.
it.each([
  ["密码", "mima", true],
  ["密码", "mim", true],
  ["修改密码", "mima", true],
  ["周杰伦", "zhoujielun", true],
  ["周杰伦", "jielun", true],
  ["周杰伦", "zjl", true],
  ["西安", "xian", true],
  ["绿色", "lvse", true],
  ["磁盘", "ip", false],
  ["成员账号", "anghao", false],
  ["西安", "ian", false],
])("matching %s with %s is %s", async (text, query, found) => {
  const matches = await loadPinyin();
  expect(matches(text, query)).toBe(found);
});

it("finds 修改密码 in a settings search for mima", async () => {
  const found = searchSettings(searchEntries, "mima", () => "", await loadPinyin());
  expect(found.map((entry) => entry.title)).toContain("修改密码");
});
