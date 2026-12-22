import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import { deferred } from "../test/deferred";
import { session } from "../test/fixtures";
import { pageFor, type WebSearchOptions, webSearchHandlers, webSearchStatus } from "../test/handlers/websearch";
import { apiError, http, server } from "../test/server";
import type { WebSearchQuery, WebSearchUpdate } from "./api";
import { resetWebSearch } from "./status";
import { durationText, WebSearchPanel } from "./WebSearchPanel";

function serve(options: WebSearchOptions = {}) {
  const webSearch = webSearchHandlers(options);
  server.use(...webSearch.handlers);
  return webSearch.sent;
}

async function search(text: string) {
  const user = userEvent.setup();
  await user.type(await screen.findByRole("searchbox", { name: "搜索内容" }), text);
  await user.click(screen.getByRole("button", { name: "搜索" }));
  return user;
}

const emptyUpdate: WebSearchUpdate = {
  results: [],
  found: [],
  answers: [],
  suggestions: [],
  unresponsive: [],
  paused: [],
  busy: [],
  pending: 0,
  answered: 0,
};

function exampleUpdate(query: WebSearchQuery, label: string, pending = 0): WebSearchUpdate {
  return {
    ...emptyUpdate,
    results: pageFor(query).results.map((item, index) => ({
      ...item,
      title: `${label} ${index + 1}`,
      url: `https://synthetic.invalid/${encodeURIComponent(label)}/${index + 1}`,
    })),
    pending,
  };
}

function ndjson(body: ReadableStream<Uint8Array> | string) {
  return new HttpResponse(body, { headers: { "Content-Type": "application/x-ndjson" } });
}

const frame = (update: WebSearchUpdate) => `${JSON.stringify(update)}
`;

describe("网页搜索", () => {
  beforeEach(() => setSession(session()));
  afterEach(() => {
    setSession();
    resetWebSearch();
    vi.restoreAllMocks();
    // jsdom has no execCommand; the copy test puts one on the document.
    Reflect.deleteProperty(document, "execCommand");
  });

  it("searches the web with the text in the body and links out", async () => {
    const sent = serve();
    render(<WebSearchPanel />);
    await search("流浪地球");

    const results = await screen.findByRole("list", { name: "搜索结果" });
    const first = within(results).getByRole("link", { name: "流浪地球 第 1 条" });
    expect(first).toHaveAttribute("href", "https://example.org/web/1");
    expect(first).toHaveAttribute("target", "_blank");
    expect(first).toHaveAttribute("rel", "noopener noreferrer");
    expect(sent.queries).toEqual([{ q: "流浪地球", category: "web", page: 1 }]);
    expect(sent.urls[0]).not.toContain("%E6%B5%81");
    // VNAS neither reads the results nor types in the window (#359).
    expect(results.closest("[data-vnas-private]")).toHaveAttribute("data-vnas-private", "网页搜索");
    expect(screen.getByText("2 条结果")).toBeInTheDocument();
    expect(screen.getByRole("complementary", { name: "流浪地球" })).toHaveTextContent("百科摘要");
    expect(screen.getByRole("link", { name: "example.org" })).toHaveAttribute("href", "https://example.org/wiki");

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "更多结果" }));
    const next = await screen.findByRole("link", { name: "流浪地球 第 3 条" });
    expect(sent.queries.at(-1)).toEqual({ q: "流浪地球", category: "web", page: 2 });
    // Each page after the first starts under its number.
    expect(screen.getByRole("separator")).toHaveTextContent("第 2 页");
    expect(next.closest("ol")).not.toBe(results);
    expect(screen.getByText("4 条结果")).toBeInTheDocument();
  });

  it("searches the same text in another tab", async () => {
    const sent = serve();
    render(<WebSearchPanel />);
    const user = await search("周杰伦");
    await screen.findByRole("list", { name: "搜索结果" });

    await user.click(screen.getByRole("tab", { name: "视频" }));
    const videos = await screen.findByRole("list", { name: "视频结果" });
    expect(within(videos).getAllByText("3:53")).toHaveLength(2);
    expect(within(videos).getAllByText(/哔哩哔哩 · 示例作者/)).toHaveLength(2);
    expect(sent.queries.at(-1)).toEqual({ q: "周杰伦", category: "videos", page: 1 });

    // A tab searches what the box holds, even before Enter.
    const box = screen.getByRole("searchbox", { name: "搜索内容" });
    await user.clear(box);
    await user.type(box, "晴天");
    await user.click(screen.getByRole("tab", { name: "资讯" }));
    await user.selectOptions(await screen.findByRole("combobox", { name: "发布时间" }), "一周内");
    await screen.findByRole("list", { name: "搜索结果" });
    expect(sent.queries.at(-2)).toEqual({ q: "晴天", category: "news", page: 1 });
    expect(sent.queries.at(-1)).toEqual({ q: "晴天", category: "news", page: 1, timeRange: "week" });
  });

  it("shows the torrent tab only while it is on, and copies a magnet link", async () => {
    serve({ status: webSearchStatus(true, false) });
    const { unmount } = render(<WebSearchPanel />);
    await screen.findByRole("tab", { name: "网页" });
    expect(screen.queryByRole("tab", { name: "种子" })).not.toBeInTheDocument();
    unmount();
    resetWebSearch();

    serve({ status: webSearchStatus(true, true) });
    render(<WebSearchPanel />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("tab", { name: "种子" }));
    await search("big buck bunny");
    const torrents = await screen.findByRole("list", { name: "种子结果" });
    expect(within(torrents).getByRole("link", { name: "big buck bunny 第 1 条" })).toHaveAttribute(
      "href",
      "magnet:?xt=urn:btih:1",
    );
    expect(within(torrents).getAllByText("886 MiB")).toHaveLength(2);
    const copy = vi.fn(() => true);
    Object.defineProperty(document, "execCommand", { value: copy, configurable: true });
    await user.click(within(torrents).getByRole("button", { name: "复制“big buck bunny 第 1 条”的磁力链接" }));
    expect(copy).toHaveBeenCalledWith("copy");
    expect(await screen.findByText("已复制磁力链接")).toBeInTheDocument();
  });

  it("tells a refused search apart from engines that did not answer", async () => {
    let refuse = true;
    serve({
      answer: (query) =>
        refuse
          ? { status: 429, code: "too_many_searches" }
          : {
              results: [],
              found: [],
              answers: [],
              suggestions: [],
              unresponsive: query.category === "web" ? ["百度", "搜狗", "360 搜索"] : [],
              paused: [],
              busy: [],
              pending: 0,
              answered: query.category === "web" ? 0 : 1,
            },
    });
    render(<WebSearchPanel />);
    const user = await search("天气");
    expect(await screen.findByRole("alert")).toHaveTextContent("搜索太频繁，请稍后再试");

    refuse = false;
    await user.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("搜索引擎都没有响应，请稍后再试");

    await user.click(screen.getByRole("tab", { name: "图片" }));
    expect(await screen.findByText("没有找到与“天气”相关的结果")).toBeInTheDocument();
  });

  it("shows the engines that answered first and adds the others' results below", async () => {
    let release = () => {};
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    serve({
      hold,
      answer: (query) => {
        const page = pageFor(query);
        const [first, second] = page.results;
        return [
          { ...page, results: [first], unresponsive: [], pending: 2 },
          {
            ...page,
            results: [second],
            found: [{ url: first.url, engines: ["百度", "搜狗"] }],
            suggestions: [],
            pending: 0,
          },
        ];
      },
    });
    render(<WebSearchPanel />);
    await search("流浪地球");
    const results = await screen.findByRole("list", { name: "搜索结果" });
    expect(within(results).getAllByRole("listitem")).toHaveLength(1);
    expect(screen.getByText("1 条结果 · 还有 2 个引擎在搜索")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "更多结果" })).not.toBeInTheDocument();

    release();
    expect(await within(results).findByRole("link", { name: "流浪地球 第 2 条" })).toBeInTheDocument();
    expect(within(results).getAllByRole("listitem")[0]).toHaveTextContent("百度、搜狗");
    expect(screen.queryByText(/还有 2 个引擎在搜索/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "更多结果" })).toBeInTheDocument();
  });

  it("keeps what came when a search breaks off, and searches that page again", async () => {
    let cut = true;
    const sent = serve({
      answer: (query) => (cut ? { ...pageFor(query), pending: 3 } : pageFor(query)),
    });
    render(<WebSearchPanel />);
    const user = await search("流浪地球");
    expect(await screen.findByRole("alert")).toHaveTextContent("搜索中断，请重试");
    expect(screen.getByRole("link", { name: "流浪地球 第 1 条" })).toBeInTheDocument();

    cut = false;
    await user.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByRole("button", { name: "更多结果" })).toBeInTheDocument();
    expect(sent.queries.at(-1)).toEqual({ q: "流浪地球", category: "web", page: 1 });
    expect(screen.getAllByRole("link", { name: "流浪地球 第 1 条" })).toHaveLength(1);
  });

  it.each([1, 2])("keeps received content on page %i during retry and replaces only that page", async (page) => {
    serve();
    const recover503 = deferred();
    const freshContent = deferred();
    const terminal = deferred();
    const requests: WebSearchQuery[] = [];
    let attempts = 0;
    server.use(
      http.post("/api/v1/web-search/query", async ({ request, response }) => {
        const query = await request.json();
        requests.push(query);
        if (query.page !== page) return response.untyped(ndjson(frame(exampleUpdate(query, "前一页"))));
        if (++attempts === 1) {
          return response.untyped(
            ndjson(
              frame({
                ...exampleUpdate(query, "已收到", 2),
                answers: [{ text: "旧的直接答案" }],
                infobox: { title: "旧的资料" },
              }),
            ),
          );
        }
        if (attempts === 2) {
          await recover503.promise;
          return response(503).json(apiError("web_search_unavailable"));
        }
        const encoder = new TextEncoder();
        return response.untyped(
          ndjson(
            new ReadableStream({
              async start(stream) {
                stream.enqueue(encoder.encode(frame({ ...emptyUpdate, pending: 2, unresponsive: ["搜狗"] })));
                await freshContent.promise;
                stream.enqueue(
                  encoder.encode(frame({ ...emptyUpdate, pending: 1, answers: [{ text: "新的直接答案" }] })),
                );
                await terminal.promise;
                stream.enqueue(encoder.encode(frame(exampleUpdate(query, "新结果"))));
                stream.close();
              },
            }),
          ),
        );
      }),
    );
    render(<WebSearchPanel />);
    try {
      await search("示例资料");
      let earlier: HTMLElement | undefined;
      if (page === 2) {
        earlier = await screen.findByRole("link", { name: "前一页 1" });
        fireEvent.click(screen.getByRole("button", { name: "更多结果" }));
      }
      await screen.findByRole("alert");
      const old = screen.getByRole("link", { name: "已收到 1" });
      fireEvent.click(screen.getByRole("button", { name: "重试" }));
      expect(screen.getByRole("link", { name: "已收到 1" })).toBe(old);
      expect(screen.getByText("旧的直接答案")).toBeVisible();
      expect(screen.getByRole("complementary", { name: "旧的资料" })).toBeVisible();
      expect(screen.getByRole("tabpanel")).toHaveAttribute("aria-busy", "true");
      expect(screen.queryByRole("button", { name: "更多结果" })).toBeNull();

      recover503.resolve();
      expect(await screen.findByRole("alert")).toHaveTextContent("网页搜索暂时不可用");
      expect(screen.getByRole("link", { name: "已收到 1" })).toBe(old);
      expect(screen.getByRole("tabpanel")).not.toHaveAttribute("aria-busy");

      fireEvent.click(screen.getByRole("button", { name: "重试" }));
      await screen.findByText(/还有 2 个引擎在搜索/);
      expect(screen.getByRole("link", { name: "已收到 1" })).toBe(old);
      expect(screen.queryByText(/没有找到与/)).toBeNull();
      freshContent.resolve();
      expect(await screen.findByText("新的直接答案")).toBeVisible();
      expect(screen.queryByRole("link", { name: "已收到 1" })).toBeNull();
      expect(screen.queryByText("旧的直接答案")).toBeNull();
      expect(screen.queryByRole("complementary", { name: "旧的资料" })).toBeNull();
      terminal.resolve();
      const first = await screen.findByRole("link", { name: "新结果 1" });
      expect(
        within(first.closest("ol")!)
          .getAllByRole("link")
          .map((item) => item.textContent),
      ).toEqual(["新结果 1", "新结果 2"]);
      if (earlier) expect(screen.getByRole("link", { name: "前一页 1" })).toBe(earlier);
      expect(requests).toEqual(
        (page === 1 ? [1, 1, 1] : [1, 2, 2, 2]).map((page) => ({ q: "示例资料", category: "web", page })),
      );
    } finally {
      recover503.resolve();
      freshContent.resolve();
      terminal.resolve();
    }
  });

  it("does not evict the retried later page for an answer or box already covered by an earlier page", async () => {
    serve();
    const finish = deferred();
    let second = 0;
    server.use(
      http.post("/api/v1/web-search/query", async ({ request, response }) => {
        const query = await request.json();
        if (query.page === 1) {
          return response.untyped(
            ndjson(
              frame({
                ...exampleUpdate(query, "第一页"),
                answers: [{ text: "第一页已有的答案" }],
                infobox: { title: "第一页的信息框" },
              }),
            ),
          );
        }
        if (++second === 1) return response.untyped(ndjson(frame(exampleUpdate(query, "第二页已收到", 2))));
        const encoder = new TextEncoder();
        return response.untyped(
          ndjson(
            new ReadableStream({
              async start(stream) {
                stream.enqueue(
                  encoder.encode(
                    frame({
                      ...emptyUpdate,
                      answers: [{ text: "第一页已有的答案" }],
                      infobox: { title: "被第一页覆盖的信息框" },
                      pending: 2,
                    }),
                  ),
                );
                await finish.promise;
                stream.enqueue(encoder.encode(frame(emptyUpdate)));
                stream.close();
              },
            }),
          ),
        );
      }),
    );
    render(<WebSearchPanel />);
    try {
      await search("示例资料");
      fireEvent.click(await screen.findByRole("button", { name: "更多结果" }));
      const first = await screen.findByRole("link", { name: "第一页 1" });
      const retained = await screen.findByRole("link", { name: "第二页已收到 1" });
      fireEvent.click(await screen.findByRole("button", { name: "重试" }));
      await screen.findByText(/还有 2 个引擎在搜索/);
      expect(screen.getByRole("link", { name: "第二页已收到 1" })).toBe(retained);
      expect(screen.getAllByText("第一页已有的答案")).toHaveLength(1);
      expect(screen.queryByRole("complementary", { name: "被第一页覆盖的信息框" })).toBeNull();
      finish.resolve();
      await waitFor(() => expect(screen.queryByRole("link", { name: "第二页已收到 1" })).toBeNull());
      expect(screen.getByRole("link", { name: "第一页 1" })).toBe(first);
      expect(screen.getByRole("complementary", { name: "第一页的信息框" })).toBeVisible();
      expect(screen.queryByRole("alert")).toBeNull();
      expect(second).toBe(2);
    } finally {
      finish.resolve();
    }
  });

  it("keeps the visible picture page until the retry has a renderable picture", async () => {
    serve();
    const nextPicture = deferred();
    let images = 0;
    server.use(
      http.post("/api/v1/web-search/query", async ({ request, response }) => {
        const query = await request.json();
        if (query.category !== "images") return response.untyped(ndjson(frame(exampleUpdate(query, "普通结果"))));
        if (++images === 1) return response.untyped(ndjson(frame(exampleUpdate(query, "已收到的图片", 2))));
        const encoder = new TextEncoder();
        const hidden = exampleUpdate(query, "暂不可显示的图片", 2);
        return response.untyped(
          ndjson(
            new ReadableStream({
              async start(stream) {
                stream.enqueue(
                  encoder.encode(
                    frame({ ...hidden, results: hidden.results.map((item) => ({ ...item, thumbnail: undefined })) }),
                  ),
                );
                await nextPicture.promise;
                stream.enqueue(encoder.encode(frame(exampleUpdate(query, "新的图片"))));
                stream.close();
              },
            }),
          ),
        );
      }),
    );
    render(<WebSearchPanel />);
    try {
      await search("示例图片");
      fireEvent.click(await screen.findByRole("tab", { name: "图片" }));
      await screen.findByRole("alert");
      const retained = screen.getByTitle("已收到的图片 1");
      expect(retained).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "重试" }));
      await screen.findByText(/还有 2 个引擎在搜索/);
      expect(screen.getByTitle("已收到的图片 1")).toBe(retained);
      expect(screen.queryByTitle("暂不可显示的图片 1")).toBeNull();
      nextPicture.resolve();
      expect(await screen.findByTitle("新的图片 1")).toBeVisible();
      expect(screen.queryByTitle("已收到的图片 1")).toBeNull();
      expect(screen.queryByTitle("暂不可显示的图片 1")).toBeNull();
      expect(images).toBe(2);
    } finally {
      nextPicture.resolve();
    }
  });

  it("keeps the retry page through bad or all-silent frames but clears it on a verified empty end", async () => {
    serve();
    let reads = 0;
    server.use(
      http.post("/api/v1/web-search/query", async ({ request, response }) => {
        const query = await request.json();
        switch (++reads) {
          case 1:
            return response.untyped(ndjson(frame(exampleUpdate(query, "已收到", 2))));
          case 2:
            return response.untyped(ndjson(`${frame(emptyUpdate)}{"pending":`));
          case 3:
            return response.untyped(
              ndjson(`${JSON.stringify({ ...emptyUpdate, pending: "0" })}
`),
            );
          case 4:
            return response.untyped(ndjson(frame({ ...emptyUpdate, unresponsive: ["百度", "搜狗", "360 搜索"] })));
          default:
            return response.untyped(ndjson(frame({ ...emptyUpdate, answered: 3 })));
        }
      }),
    );
    render(<WebSearchPanel />);
    await search("示例资料");
    await screen.findByRole("alert");
    for (const message of ["服务返回的内容不完整", "服务返回的内容不完整", "搜索引擎都没有响应"]) {
      fireEvent.click(screen.getByRole("button", { name: "重试" }));
      expect(await screen.findByRole("alert")).toHaveTextContent(message);
      expect(screen.getByRole("link", { name: "已收到 1" })).toBeVisible();
      expect(screen.queryByText(/没有找到与/)).toBeNull();
      expect(screen.queryByRole("button", { name: "更多结果" })).toBeNull();
    }
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByText("没有找到与“示例资料”相关的结果")).toBeVisible();
    expect(screen.queryByRole("link", { name: "已收到 1" })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(reads).toBe(5);
  });

  // A later page leaves engines out, and one paused website can be several
  // engines, so fewer notices than the tab has engines can be all of them.
  it("keeps a later page when none of the engines it asked answered the retry", async () => {
    serve();
    let retries = 0;
    server.use(
      http.post("/api/v1/web-search/query", async ({ request, response }) => {
        const query = await request.json();
        if (query.page !== 2) return response.untyped(ndjson(frame({ ...exampleUpdate(query, "首页"), answered: 3 })));
        if (++retries === 1)
          return response.untyped(ndjson(frame({ ...exampleUpdate(query, "次页", 1), answered: 1 })));
        return response.untyped(
          ndjson(
            frame({
              ...emptyUpdate,
              paused: [{ engine: "百度", reason: "captcha", until: "2026-11-02T08:30:00Z" }],
              answered: retries === 2 ? 0 : 1,
            }),
          ),
        );
      }),
    );
    render(<WebSearchPanel />);
    const user = await search("示例资料");
    await user.click(await screen.findByRole("button", { name: "更多结果" }));
    await screen.findByRole("alert");
    await user.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByText("搜索引擎暂时不可用，请稍后再试")).toBeVisible();
    expect(screen.getByRole("link", { name: "次页 1" })).toBeVisible();

    // One engine answered that there is nothing: that empties the page.
    await user.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(screen.queryByRole("link", { name: "次页 1" })).toBeNull());
    expect(screen.getByRole("link", { name: "首页 1" })).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("rejects a frame that breaks the contract and keeps the page it would have replaced", async () => {
    serve();
    let reads = 0;
    server.use(
      http.post("/api/v1/web-search/query", async ({ request, response }) => {
        const query = await request.json();
        if (++reads === 1) return response.untyped(ndjson(frame(exampleUpdate(query, "已收到", 2))));
        // A box whose text is an object would throw when rendered.
        const box = { title: "示例", content: { text: "不是文字" } };
        return response.untyped(
          ndjson(`${JSON.stringify({ ...emptyUpdate, infobox: box })}
`),
        );
      }),
    );
    render(<WebSearchPanel />);
    await search("示例资料");
    await screen.findByRole("alert");
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("服务返回的内容不完整");
    expect(screen.getByRole("link", { name: "已收到 1" })).toBeVisible();
    expect(screen.queryByText("不是文字")).toBeNull();
    expect(reads).toBe(2);
  });

  it.each([
    [401, "authentication_required"],
    [403, "web_search_disabled"],
  ] as const)("retires received results when a retry is definitively refused (%i)", async (status, code) => {
    serve();
    let reads = 0;
    server.use(
      http.post("/api/v1/web-search/query", async ({ request, response }) => {
        const query = await request.json();
        if (++reads === 1) return response.untyped(ndjson(frame(exampleUpdate(query, "已收到", 1))));
        return response(status).json(apiError(code));
      }),
    );
    render(<WebSearchPanel />);
    await search("示例资料");
    await screen.findByRole("alert");
    expect(screen.getByRole("link", { name: "已收到 1" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "重试" })).toBeNull());
    expect(await screen.findByRole("alert")).toHaveTextContent(status === 401 ? "登录已失效" : "管理员已关闭网页搜索");
    expect(screen.queryByRole("link", { name: "已收到 1" })).toBeNull();
    expect(reads).toBe(2);
  });

  it("offers retry when search ends after an empty partial update", async () => {
    let interrupted = true;
    const sent = serve({
      answer: (query) =>
        interrupted ? { ...pageFor(query), results: [], infobox: undefined, pending: 3 } : pageFor(query),
    });
    render(<WebSearchPanel />);
    const user = await search("流浪地球");

    expect(await screen.findByRole("alert")).toHaveTextContent("搜索中断，请重试");
    expect(screen.queryByText(/没有找到与/)).not.toBeInTheDocument();
    interrupted = false;
    await user.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByRole("link", { name: "流浪地球 第 1 条" })).toBeInTheDocument();
    expect(sent.queries.map(({ page }) => page)).toEqual([1, 1]);
  });

  it("keeps a direct answer visible if the search is interrupted and after a successful retry", async () => {
    let release = () => {};
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    let interrupted = true;
    serve({
      hold,
      answer: (query) => {
        const page = {
          ...pageFor(query),
          results: [],
          answers: [{ text: "计算结果：4" }],
          infobox: undefined,
          suggestions: [],
          unresponsive: [],
        };
        return interrupted
          ? [
              { ...page, pending: 2 },
              { ...page, answers: [], pending: 1 },
            ]
          : page;
      },
    });
    render(<WebSearchPanel />);
    const user = await search("2+2");
    try {
      expect(await screen.findByText("计算结果：4")).toBeInTheDocument();
      expect(screen.getByText(/还有 2 个引擎在搜索/)).toBeInTheDocument();
    } finally {
      release();
    }
    expect(await screen.findByRole("alert")).toHaveTextContent("搜索中断，请重试");
    expect(screen.getByText("计算结果：4")).toBeInTheDocument();

    interrupted = false;
    await user.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByText("计算结果：4")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByText(/正在搜索|没有找到与/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "更多结果" })).not.toBeInTheDocument();
  });

  it("shows an infobox on its own without claiming that the search was empty or still running", async () => {
    serve({ answer: (query) => ({ ...pageFor(query), results: [], unresponsive: [] }) });
    render(<WebSearchPanel />);
    await search("天气");
    expect(await screen.findByRole("complementary", { name: "天气" })).toHaveTextContent("百科摘要");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByText(/正在搜索|没有找到与/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "更多结果" })).not.toBeInTheDocument();
  });

  it("offers a retry beside an infobox on its own while engines gave no answer", async () => {
    let silent = true;
    const sent = serve({
      answer: (query) =>
        silent
          ? { ...pageFor(query), results: [], unresponsive: ["百度", "搜狗"] }
          : { ...pageFor(query), unresponsive: [] },
    });
    render(<WebSearchPanel />);
    const user = await search("天气");
    expect(await screen.findByRole("complementary", { name: "天气" })).toHaveTextContent("百科摘要");
    expect(screen.getByRole("button", { name: "2 个搜索来源没有回答" })).toBeInTheDocument();
    silent = false;
    await user.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByRole("link", { name: "天气 第 1 条" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "重试" })).not.toBeInTheDocument();
    expect(sent.queries.map(({ page }) => page)).toEqual([1, 1]);
  });

  it("keeps answers and a box received on an interrupted second page only until retry", async () => {
    let interrupted = true;
    serve({
      answer: (query) => ({
        ...pageFor(query),
        answers: [{ text: "已有答案" }],
        infobox: undefined,
        ...(query.page === 2 && interrupted
          ? {
              results: [],
              pending: 1,
              answers: [{ text: "已有答案" }, { text: "第二页答案" }],
              infobox: { title: "第二页资料", content: "第二页摘要" },
            }
          : {}),
      }),
    });
    render(<WebSearchPanel />);
    const user = await search("天气");
    await user.click(await screen.findByRole("button", { name: "更多结果" }));
    await screen.findByRole("alert");
    expect(screen.getAllByText("已有答案")).toHaveLength(1);
    expect(screen.getByText("第二页答案")).toBeVisible();
    expect(screen.getByText("第二页摘要")).toBeVisible();
    interrupted = false;
    await user.click(screen.getByRole("button", { name: "重试" }));
    await screen.findByRole("link", { name: "天气 第 3 条" });
    expect(screen.queryByText("第二页答案")).toBeNull();
    expect(screen.queryByText("第二页摘要")).toBeNull();
    expect(screen.getAllByText("已有答案")).toHaveLength(1);
  });

  it("retries a page that was interrupted before its first result without replacing earlier pages", async () => {
    let interrupted = true;
    const sent = serve({
      answer: (query) =>
        interrupted && query.page === 2
          ? { ...pageFor(query), results: [], infobox: undefined, pending: 2 }
          : pageFor(query),
    });
    render(<WebSearchPanel />);
    const user = await search("流浪地球");
    await user.click(await screen.findByRole("button", { name: "更多结果" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("搜索中断，请重试");
    expect(screen.getByRole("link", { name: "流浪地球 第 1 条" })).toBeInTheDocument();

    interrupted = false;
    await user.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByRole("link", { name: "流浪地球 第 3 条" })).toBeInTheDocument();
    expect(screen.getAllByRole("link", { name: "流浪地球 第 1 条" })).toHaveLength(1);
    expect(sent.queries.map(({ page }) => page)).toEqual([1, 2, 2]);
  });

  it("names the engines that gave no answer, by reason, when asked", async () => {
    serve({
      answer: (query) =>
        query.q === "天气"
          ? {
              ...pageFor(query),
              unresponsive: ["Google", "DuckDuckGo"],
              paused: [{ engine: "百度", reason: "captcha", until: "2026-11-02T08:30:00Z" }],
              busy: ["搜狗"],
            }
          : {
              ...pageFor(query),
              results: [],
              infobox: undefined,
              answered: 0,
              unresponsive: ["360 搜索"],
              paused: [{ engine: "百度", reason: "captcha", until: "2026-11-02T08:30:00Z" }],
              busy: ["搜狗"],
            },
    });
    render(<WebSearchPanel />);
    const user = await search("天气");
    const silent = await screen.findByRole("button", { name: "4 个搜索来源没有回答" });
    expect(screen.queryByText("Google、DuckDuckGo")).not.toBeInTheDocument();
    await user.click(silent);
    const panel = await screen.findByRole("dialog", { name: "没有回答的引擎" });
    expect(within(panel).getByRole("heading", { name: "未响应 2" })).toBeInTheDocument();
    expect(within(panel).getByText("Google、DuckDuckGo")).toBeInTheDocument();
    expect(within(panel).getByRole("heading", { name: "被网站拦截，暂停中 1" })).toBeInTheDocument();
    expect(within(panel).getByText(/^百度（要求验证码，.+ 恢复）$/)).toBeInTheDocument();
    expect(within(panel).getByRole("heading", { name: "搜索太频繁，本次跳过 1" })).toBeInTheDocument();
    await user.keyboard("{Escape}");

    const box = screen.getByRole("searchbox");
    await user.clear(box);
    await user.type(box, "台风{Enter}");
    expect(await screen.findByRole("alert")).toHaveTextContent("搜索引擎暂时不可用，请稍后再试");
  });

  it("offers a retry when nothing was found while engines gave no answer", async () => {
    const sent = serve({
      answer: (query) => ({
        ...pageFor(query),
        results: [],
        infobox: undefined,
        suggestions: [],
        unresponsive: ["百度", "搜狗"],
      }),
    });
    render(<WebSearchPanel />);
    const user = await search("天气");
    expect(await screen.findByText("没有找到与“天气”相关的结果")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "2 个搜索来源没有回答" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "重试" }));
    expect(sent.queries).toHaveLength(2);
  });

  it("shows papers, packages, places and tracks with their own details", async () => {
    serve();
    render(<WebSearchPanel />);
    const user = await search("sqlite");
    await screen.findByRole("list", { name: "搜索结果" });

    await user.click(screen.getByRole("tab", { name: "学术" }));
    const paper = (await screen.findByRole("link", { name: "sqlite 第 1 条" })).closest("li") as HTMLElement;
    expect(paper).toHaveTextContent("Renxi Wang、Haonan Li、Xudong Han 等 4 人 · Scientific Reports · 2024年2月18日");
    expect(within(paper).getByRole("link", { name: "PDF" })).toHaveAttribute("href", "https://example.org/paper-1.pdf");
    expect(within(paper).getByRole("link", { name: "DOI 10.1038/example.1" })).toHaveAttribute(
      "href",
      "https://doi.org/10.1038/example.1",
    );

    await user.click(screen.getByRole("tab", { name: "IT" }));
    const repository = (await screen.findByRole("link", { name: "sqlite 第 1 条 4.1.1" })).closest("li") as HTMLElement;
    expect(repository).toHaveTextContent("Kriasoft · MIT License · 热度 65,414");
    expect(within(repository).getByRole("link", { name: "源代码" })).toHaveAttribute(
      "href",
      "https://example.org/source",
    );

    await user.click(screen.getByRole("tab", { name: "地图" }));
    const place = (await screen.findByRole("link", { name: "sqlite 第 1 条" })).closest("li") as HTMLElement;
    expect(place).toHaveTextContent("北山街, 杭州市, 中国 · 30.2431, 120.1459");

    await user.click(screen.getByRole("tab", { name: "音乐" }));
    const tracks = await screen.findByRole("list", { name: "音乐结果" });
    expect(within(tracks).getAllByRole("link")[0]).toHaveTextContent("sqlite 第 1 条周杰倫 · YouTube4:30");
  });

  it("moves between tabs with the arrow keys and searches only the one chosen", async () => {
    const sent = serve();
    render(<WebSearchPanel />);
    const user = await search("天气");
    await screen.findByRole("list", { name: "搜索结果" });
    screen.getByRole("tab", { name: "网页" }).focus();
    await user.keyboard("{ArrowRight}{ArrowRight}");
    expect(screen.getByRole("tab", { name: "视频" })).toHaveFocus();
    expect(sent.queries).toHaveLength(1);
    await user.keyboard("{Enter}");
    expect(await screen.findByRole("list", { name: "视频结果" })).toBeInTheDocument();
    expect(sent.queries.at(-1)).toEqual({ q: "天气", category: "videos", page: 1 });
  });

  it("leaves no gap for a picture that does not load", async () => {
    serve();
    render(<WebSearchPanel />);
    const user = await search("猫");
    await screen.findByRole("list", { name: "搜索结果" });
    await user.click(screen.getByRole("tab", { name: "图片" }));
    const images = await screen.findByRole("list", { name: "图片结果" });
    expect(within(images).getAllByRole("listitem")).toHaveLength(2);
    const [broken] = images.querySelectorAll("img");
    fireEvent.error(broken);
    expect(within(images).getAllByRole("listitem")).toHaveLength(1);
  });

  it("says when an administrator has turned web search off", async () => {
    serve({ status: webSearchStatus(false) });
    render(<WebSearchPanel />);
    expect(await screen.findByText("管理员已关闭网页搜索")).toBeInTheDocument();
    expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
  });

  it("reads durations as a clock", () => {
    expect(durationText(5)).toBe("0:05");
    expect(durationText(233)).toBe("3:53");
    expect(durationText(8189)).toBe("2:16:29");
  });
});
