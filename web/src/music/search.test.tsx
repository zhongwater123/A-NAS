import { act, fireEvent, screen, within } from "@testing-library/react";
import { expect, it, onTestFinished, vi } from "vitest";

import * as pinyin from "./pinyin";
import { openMusic, rowOf, setupMusicPanel } from "./testMusicPanel";
import { track } from "./testTracks";

setupMusicPanel();

const savedSearches = () => window.localStorage.getItem("a-nas.music.user:u1.searches");

// openSearch focuses the sidebar's field, or the one a narrow window has in the page.
async function openSearch(narrow = false) {
  await openMusic({
    tracks: [
      track("file:a", { title: "晴天", artist: "周杰伦", artists: ["周杰伦"] }),
      track("file:b", { title: "ZJL Demo" }),
    ],
  });
  const navigation = within(screen.getByRole("navigation", { name: "音乐导航" }));
  let input = navigation.getByRole("searchbox");
  if (narrow) {
    fireEvent.click(navigation.getByLabelText("搜索"));
    input = within(screen.getByRole("main")).getByRole("searchbox", { hidden: true });
  } else {
    fireEvent.focus(input);
  }
  expect(screen.getByRole("heading", { name: "搜索" })).toBeVisible();
  return { input, type: (value: string) => fireEvent.change(input, { target: { value } }) };
}

function fakeTimers() {
  onTestFinished(() => {
    vi.useRealTimers();
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  return (milliseconds: number) => act(() => vi.advanceTimersByTime(milliseconds));
}

it("remembers a search that stood for a moment and repeats it from the list", async () => {
  const { type } = await openSearch();
  const pass = fakeTimers();
  type("晴");
  type("晴天");
  expect(screen.queryByText("正在加载拼音搜索…")).toBeNull();
  pass(1500);
  expect(savedSearches()).toBe('["晴天"]');
  fireEvent.click(screen.getByRole("button", { name: "清除搜索" }));
  fireEvent.click(screen.getByRole("button", { name: "晴天" }));
  expect(screen.getByRole("heading", { name: "“晴天”" })).toBeVisible();
  expect(rowOf("晴天")).toBeVisible();
});

// Browsers differ in when the last input of an input method comes, and whether it still counts as composing.
it.each([
  { narrow: false, last: "before", isComposing: true },
  { narrow: true, last: "after", isComposing: false },
  { narrow: false, last: "after", isComposing: true },
])("searches for the word an input method wrote, not for its letters ($last the end, $isComposing)", async (row) => {
  const { input } = await openSearch(row.narrow);
  const pass = fakeTimers();
  fireEvent.compositionStart(input);
  fireEvent.input(input, { target: { value: "qingtian" }, isComposing: true });
  expect(input).toHaveValue("qingtian");
  pass(1600);
  expect(savedSearches()).toBeNull();
  const write = () => fireEvent.input(input, { target: { value: "晴天" }, isComposing: row.isComposing });
  act(() => {
    if (row.last === "before") write();
    fireEvent.compositionEnd(input, { data: "晴天" });
    if (row.last === "after") write();
  });
  pass(0);
  expect(screen.getByRole("heading", { name: "“晴天”" })).toBeVisible();
  pass(1600);
  expect(savedSearches()).toBe('["晴天"]');
});

it("finds text while pinyin cannot be loaded, and pinyin after a retry", async () => {
  vi.spyOn(pinyin, "loadPinyin").mockRejectedValueOnce(new Error("offline"));
  const { input, type } = await openSearch();
  type("zjl");
  expect(await screen.findByText("拼音搜索暂不可用，仅匹配文字。")).toBeVisible();
  expect(screen.getByText("ZJL Demo")).toBeVisible();
  expect(screen.queryByText("晴天")).toBeNull();
  // One word that needs pinyin is enough, also in full-width letters.
  type("晴天 ｚｊｌ");
  fireEvent.click(screen.getByRole("button", { name: "重试拼音搜索" }));
  expect(await screen.findByText("晴天")).toBeVisible();
  expect(screen.queryByText("拼音搜索暂不可用，仅匹配文字。")).toBeNull();
  type("不存在的歌");
  expect(screen.getByRole("heading", { name: "没有找到" })).toBeVisible();
  fireEvent.keyDown(input, { key: "Escape" });
  expect(input).toHaveValue("");
});
