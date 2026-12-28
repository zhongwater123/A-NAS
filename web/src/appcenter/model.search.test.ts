import { describe, expect, it } from "vitest";

import type { CatalogApp } from "./api";
import { search } from "./model";

const alpha: CatalogApp = {
  id: "alpha",
  title: "标签",
  category: "tools",
  tagline: "便签",
  description: "笔记 知识",
  notes: "",
  version: "",
  author: "",
  developer: "",
  website: "",
  repo: "",
  docs: "",
  updated: "",
  scheme: "",
  path: "",
  state: "available",
  running: 0,
  total: 0,
};

const beta: CatalogApp = {
  ...alpha,
  id: "beta",
  title: "整理",
  category: "notes",
  tagline: "标签",
  description: "",
};

describe("catalog search", () => {
  it("puts a title match ahead of several category and tagline matches", () => {
    expect(search([beta, alpha], "笔记 知识 标签")).toEqual([alpha, beta]);
  });

  it("treats a word in the app ID as a name match", () => {
    const other = { ...beta, tagline: "Alpha" };
    expect(search([other, alpha], "ALP 笔记 知识")).toEqual([alpha, other]);
  });

  it("counts a word once regardless of case and keeps catalog order on ties", () => {
    const first = { ...alpha, tagline: "Plan", description: "Note" };
    const second = { ...beta, title: "标签", tagline: "Note", description: "Plan" };
    expect(search([first, second], "标签 plan note NOTE")).toEqual([first, second]);
  });

  it("keeps the weighted score within each group", () => {
    const named = { ...alpha, id: "gamma", tagline: "笔记" };
    const description = { ...alpha, id: "delta", title: "整理", description: "笔记 标签" };
    expect(search([description, beta, alpha, named], "笔记 标签")).toEqual([named, alpha, beta, description]);
  });

  it("requires every word across fields and ignores surrounding whitespace", () => {
    expect(search([beta, alpha], "  知识\t便签\n")).toEqual([alpha]);
    expect(search([beta, alpha], "  \t")).toEqual([]);
  });
});
