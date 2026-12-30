import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it } from "vitest";

import { setSession } from "../api/client";
import { session } from "../test/fixtures";
import { type WebSearchOptions, webSearchHandlers, webSearchStatus } from "../test/handlers/websearch";
import { server } from "../test/server";
import { fixToday } from "../test/today";
import { resetWebSearch } from "../websearch/status";
import { WebSearchSection } from "./WebSearchSection";

fixToday();
beforeEach(() => setSession(session()));
afterEach(() => {
  setSession();
  resetWebSearch();
});

function open(options: WebSearchOptions = {}) {
  const webSearch = webSearchHandlers(options);
  server.use(...webSearch.handlers);
  render(<WebSearchSection />);
  return webSearch.sent;
}

it("turns web search and its torrent tab on and off", async () => {
  const sent = open({ status: webSearchStatus(true, false) });
  expect(await screen.findByText("运行中")).toBeVisible();
  const webSearch = screen.getByRole("switch", { name: "网页搜索" });
  const torrents = screen.getByRole("switch", { name: "种子搜索" });
  expect(webSearch).toBeChecked();
  expect(torrents).not.toBeChecked();
  expect(screen.getByText("百度、搜狗、360 搜索")).toBeInTheDocument();
  expect(screen.getByText("没有暂停的网站")).toBeVisible();

  await userEvent.click(torrents);
  expect(await screen.findByRole("switch", { name: "种子搜索", checked: true })).toBeEnabled();
  await userEvent.click(webSearch);
  expect(await screen.findByText("已关闭")).toBeVisible();
  expect(torrents).toBeDisabled();
  expect(sent.settings).toEqual([
    { enabled: true, torrents: true },
    { enabled: false, torrents: true },
  ]);
});

it("lists the engines paused since their site blocked them", async () => {
  const until = new Date(2026, 9, 12, 23, 30).toISOString();
  open({ status: { ...webSearchStatus(), paused: [{ engine: "百度", reason: "captcha", until }] } });
  expect(await screen.findByText("百度")).toBeVisible();
  expect(screen.getByText("要求验证码，今天 23:30 恢复")).toBeVisible();
});

it("offers SearXNG's license and the source this release was built from", async () => {
  open();
  expect(await screen.findByText("版本 2026.10.30+1cd13d98d")).toBeVisible();
  expect(screen.getByText("AGPL-3.0-or-later")).toBeVisible();
  expect(screen.getByRole("link", { name: "下载源码" })).toHaveAttribute("href", "/api/v1/web-search/source");
  expect(screen.getByRole("link", { name: "许可证" })).toHaveAttribute("target", "_blank");
  expect(screen.getByText("运行环境中的 1 个软件包")).toBeVisible();
});

it("says when the release carries no web search runtime", async () => {
  open({ license: null });
  expect(await screen.findByText("这个版本没有附带网页搜索的运行环境。")).toBeVisible();
});
