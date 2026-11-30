import { describe, expect, it } from "vitest";

import { searchEntries, searchSettings } from "../settings/search";
import { loadPinyin } from "./pinyin";

describe("pinyin matching", () => {
  it("finds full pinyin from a syllable's start, and initials", async () => {
    const matches = await loadPinyin();
    for (const [text, query] of [
      ["密码", "mima"],
      ["密码", "mim"],
      ["修改密码", "mima"],
      ["周杰伦", "zhoujielun"],
      ["周杰伦", "jielun"],
      ["周杰伦", "zjl"],
      ["西安", "xian"],
      ["绿色", "lvse"],
      ["成员账号", "zhanghao"],
    ])
      expect(matches(text, query), `${text} ${query}`).toBe(true);
  });

  it("does not find letters that only run across two syllables", async () => {
    const matches = await loadPinyin();
    // ci·pan, xi·ping, zh·ang·hao: "ip" and "anghao" start inside a syllable.
    for (const [text, query] of [
      ["磁盘", "ip"],
      ["息屏", "ip"],
      ["成员账号", "anghao"],
      ["西安", "ian"],
    ])
      expect(matches(text, query), `${text} ${query}`).toBe(false);
  });

  it("no longer answers a settings search for IP with 磁盘 and 息屏", async () => {
    const matches = await loadPinyin();
    const titles = searchSettings(searchEntries, "IP", () => "", matches).map((entry) => entry.title);
    expect(titles).not.toContain("磁盘");
    expect(titles).not.toContain("息屏");
    expect(searchSettings(searchEntries, "mima", () => "", matches).map((entry) => entry.title)).toContain("修改密码");
  });
});
