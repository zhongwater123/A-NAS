import { describe, expect, it } from "vitest";

import type { DesktopApp } from "./DesktopGrid";
import { searchApps } from "./launcherSearch";

function app(id: string, label: string, keywords?: string): DesktopApp {
  return { id, label, ariaLabel: label, keywords, tone: "", icon: null };
}

describe("launcher search", () => {
  it("ranks a prefix above several matches inside a name, then keyword-only hits", () => {
    const prefix = app("alpha", "笔记", "标签 计划");
    const inside = app("beta", "我的笔记标签计划");
    const keywords = app("gamma", "整理", "计划 笔记 标签");
    expect(searchApps([keywords, inside, prefix], "笔记 标签 计划")).toEqual([prefix, inside, keywords]);
  });

  it("uses the weighted score within a tier even when the prefix is the last word", () => {
    const first = app("alpha", "笔记标签");
    const second = app("beta", "笔记", "标签");
    expect(searchApps([second, first], "标签 笔记")).toEqual([first, second]);
  });

  it("counts normalized words once and keeps desktop order on ties", () => {
    const first = app("alpha", "Note Plan", "List");
    const second = app("beta", "Note List", "Plan");
    expect(searchApps([first, second], "note plan list ＬＩＳＴ")).toEqual([first, second]);
  });

  it("requires every word, including matches in the ID or keywords", () => {
    const first = app("alpha", "笔记", "标签");
    const second = app("beta", "笔记", "标签");
    expect(searchApps([second, first], "  ＡＬＰ\t标签\n")).toEqual([first]);
    expect(searchApps([first, second], " \t")).toEqual([]);
  });
});
