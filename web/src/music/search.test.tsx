import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import { deferred } from "../test/deferred";
import { session } from "../test/fixtures";
import { musicHandlers } from "../test/handlers/music";
import { sizedScrollers } from "../test/layout";
import { server } from "../test/server";
import type { PinyinMatch } from "./library";
import { MusicPanel } from "./MusicPanel";
import * as pinyin from "./pinyin";
import { track } from "./testTracks";

sizedScrollers();

beforeEach(() => {
  setSession(session({ id: "user:u1", username: "u1", role: "member" }));
  window.localStorage.clear();
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => undefined);
  server.use(
    ...musicHandlers({
      tracks: [
        track("file:a", { title: "晴天", artist: "周杰伦", artists: ["周杰伦"] }),
        track("file:b", { title: "ZJL Demo" }),
        track("file:c", { title: "124" }),
      ],
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

async function openSearch(inline = false) {
  const panel = render(<MusicPanel userId="user:u1" />);
  await screen.findByText("晴天");
  const nav = within(screen.getByRole("navigation", { name: "音乐导航" }));
  const sidebar = nav.getByRole("searchbox");
  // jsdom mounts both fields but does not apply the narrow container query.
  if (inline) fireEvent.click(nav.getByLabelText("搜索"));
  else fireEvent.focus(sidebar);
  const input = inline ? within(screen.getByRole("main")).getByRole("searchbox", { hidden: true }) : sidebar;
  return { ...panel, input, type: (value: string) => fireEvent.change(input, { target: { value } }) };
}

it.each(["sidebar", "inline"])("keeps %s text and IME searches independent of the pinyin chunk", async (field) => {
  const load = vi.spyOn(pinyin, "loadPinyin");
  const { input, type } = await openSearch(field === "inline");
  expect(load).not.toHaveBeenCalled();
  type("  ");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  act(() => {
    fireEvent.compositionStart(input);
    fireEvent.input(input, { target: { value: "qingtian" }, isComposing: true });
  });
  expect(input).toHaveValue("qingtian");
  act(() => vi.advanceTimersByTime(1600));
  expect(window.localStorage.getItem("a-nas.music.user:u1.searches")).toBeNull();
  // The last input may already be reflected in the field at compositionend.
  fireEvent.compositionEnd(input, { data: "晴天", target: { value: "晴天" } });
  act(() => vi.advanceTimersByTime(0));
  act(() => vi.advanceTimersByTime(1600));
  expect(screen.getByText("晴天")).toBeVisible();
  // A second edit can start with just the native composing flag.
  fireEvent.input(input, { target: { value: "zhou" }, isComposing: true });
  act(() => vi.advanceTimersByTime(1600));
  expect(window.localStorage.getItem("a-nas.music.user:u1.searches")).toBe('["晴天"]');
  fireEvent.compositionEnd(input, { data: "周杰伦", target: { value: "周杰伦" } });
  act(() => vi.advanceTimersByTime(0));
  vi.useRealTimers();
  expect(screen.getByRole("heading", { name: "“周杰伦”" })).toBeVisible();
  type("124");
  expect(screen.getByText("124")).toBeVisible();
  type("晴天zjl");
  expect(screen.getByRole("heading", { name: "没有找到" })).toBeVisible();
  expect(screen.queryByText("正在加载拼音搜索…")).toBeNull();
  expect(load).not.toHaveBeenCalled();
});

it.each(["before", "after", "after (flagged)"])("accepts the final input %s compositionend", async (order) => {
  const load = vi.spyOn(pinyin, "loadPinyin");
  const { input, type } = await openSearch();
  type("前 春天 后");
  fireEvent.compositionStart(input);
  type("前 qingtian 后");
  const end = () => fireEvent.compositionEnd(input, { data: "晴天" });
  const final = () => fireEvent.input(input, { target: { value: "前 晴天 后" }, isComposing: order !== "after" });
  act(() => {
    if (order === "before") final();
    end();
    if (order !== "before") final();
  });
  expect(await screen.findByRole("heading", { name: "“前 晴天 后”" })).toBeVisible();
  expect(load).not.toHaveBeenCalled();
  type("qingtian");
  expect(await screen.findByText("晴天")).toBeVisible();
  expect(load).toHaveBeenCalledTimes(1);
});

it.each(["晴天 zjl", "zhou jie lun", "ｚｊｌ"])("loads the real matcher for %s", async (term) => {
  const load = vi.spyOn(pinyin, "loadPinyin");
  const { type } = await openSearch();
  type(term);
  expect(await screen.findByText("晴天")).toBeVisible();
  type("");
  type("qingtian");
  expect(screen.getByText("晴天")).toBeVisible();
  expect(load).toHaveBeenCalledTimes(1);
});

it("preserves text hits when loading fails and tries once per explicit retry", async () => {
  const pending = deferred<PinyinMatch>();
  const load = vi
    .spyOn(pinyin, "loadPinyin")
    .mockReturnValueOnce(pending.promise)
    .mockRejectedValueOnce(new Error("offline"));
  const { type } = await openSearch();
  type("z");
  type("zjl");
  expect(screen.getByText("ZJL Demo")).toBeVisible();
  expect(screen.getByText("正在加载拼音搜索…")).toBeVisible();
  await act(async () => pending.reject(new Error("offline")));
  expect(screen.getByText("ZJL Demo")).toBeVisible();
  expect(screen.getByText("拼音搜索暂不可用，仅匹配文字。")).toBeVisible();
  type("晴天");
  expect(screen.queryByRole("button", { name: "重试拼音搜索" })).toBeNull();
  type("qingtian");
  expect(screen.getByText("没有找到匹配的文字")).toBeVisible();
  expect(screen.queryByText("正在加载拼音搜索…")).toBeNull();
  expect(load).toHaveBeenCalledTimes(1);
  const retry = () => screen.getByRole("button", { name: "重试拼音搜索" });
  await act(async () => {
    fireEvent.click(retry());
  });
  expect(load).toHaveBeenCalledTimes(2);
  fireEvent.click(retry());
  expect(await screen.findByText("晴天")).toBeVisible();
  expect(load).toHaveBeenCalledTimes(3);
  expect(screen.queryByText("拼音搜索暂不可用，仅匹配文字。")).toBeNull();
});

it("ignores a late failure when a text-only term replaces a pending query", async () => {
  const pending = deferred<PinyinMatch>();
  const load = vi.spyOn(pinyin, "loadPinyin").mockReturnValueOnce(pending.promise);
  const { type } = await openSearch();
  type("qingtian");
  expect(screen.queryByText("没有找到")).toBeNull();
  type("不存在的歌");
  await act(async () => pending.reject(new Error("offline")));
  expect(screen.getByText("没有找到")).toBeVisible();
  expect(screen.queryByRole("button", { name: "重试拼音搜索" })).toBeNull();
  type("zjl");
  expect(await screen.findByText("晴天")).toBeVisible();
  expect(load).toHaveBeenCalledTimes(2);
});

it.each(["clear", "leave", "switch"])("ignores a late matcher after %s", async (action) => {
  const pending = deferred<PinyinMatch>();
  const load = vi.spyOn(pinyin, "loadPinyin").mockReturnValueOnce(pending.promise);
  const { input, type, rerender } = await openSearch();
  type("zjl");
  if (action === "clear") {
    type("");
    type("qingtian");
  } else if (action === "leave") {
    fireEvent.click(screen.getByRole("button", { name: /^音乐库/ }));
    fireEvent.focus(input);
  } else {
    // Another member gets a new window: the old query does not carry over.
    rerender(<MusicPanel userId="user:u2" />);
    await screen.findByText("晴天");
    const fresh = within(screen.getByRole("navigation", { name: "音乐导航" })).getByRole("searchbox");
    expect(fresh).toHaveValue("");
    fireEvent.focus(fresh);
    fireEvent.change(fresh, { target: { value: "zjl" } });
  }
  expect(await screen.findByText("晴天")).toBeVisible();
  expect(load).toHaveBeenCalledTimes(2);
  const stale = vi.fn(() => false);
  await act(async () => pending.resolve(stale));
  expect(stale).not.toHaveBeenCalled();
  expect(screen.getByText("晴天")).toBeVisible();
});
