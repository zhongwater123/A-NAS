import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import { deferred } from "../test/deferred";
import { session } from "../test/fixtures";
import { appsHandlers } from "../test/handlers/apps";
import { container, containerSnapshot } from "../test/handlers/docker";
import { apiError, http, server } from "../test/server";
import { containerPollInterval, DockerPanel } from "./DockerPanel";

const example = container("reader");
const inventory = containerSnapshot({ containers: [example] });

function lines(first: number, count: number) {
  return Array.from({ length: count }, (_, i) => ({
    stream: "stdout" as const,
    time: "2026-10-06T00:00:00Z",
    text: `line ${first + i}`,
  }));
}

// Model dynamic row geometry. JSDOM has no native scrolling/layout; the real
// mounted DOM and line text determine each row's bounds in these tests.
function geometry(log: HTMLElement) {
  const height = (element: Element) => 18 + (Number(element.textContent?.match(/line (\d+)/)?.[1] ?? 0) % 3) * 7;
  const offset = (index: number) =>
    Array.from(log.children)
      .slice(0, index)
      .reduce((sum, el) => sum + height(el), 0);
  const rect = (top: number, h: number) => ({
    top,
    bottom: top + h,
    left: 0,
    right: 500,
    width: 500,
    height: h,
    x: 0,
    y: top,
    toJSON: () => ({}),
  });
  const original = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this === log) return rect(100, 180);
    if (this.parentElement === log) {
      const index = Array.from(log.children).indexOf(this);
      return rect(100 + offset(index) - log.scrollTop, height(this));
    }
    return original.call(this);
  });
  Object.defineProperties(log, {
    clientHeight: { configurable: true, value: 180 },
    scrollHeight: { configurable: true, get: () => offset(log.children.length) },
  });
  return { offset };
}

beforeEach(() => setSession(session({}, { expiresAt: "2026-10-13T22:00:00Z" })));
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Docker log read scope", () => {
  it("returns to exact tail and preserves its own data on a failed refresh", async () => {
    let fail200 = false;
    const reads: string[] = [];
    server.use(
      ...appsHandlers(() => []),
      http.get("/api/v1/containers", ({ response }) => response(200).json(inventory)),
      http.get("/api/v1/containers/{containerId}/logs", ({ request, response }) => {
        const tail = new URL(request.url).searchParams.get("tail")!;
        reads.push(tail);
        if (tail === "200" && fail200) return response(503).json(apiError("containers_unavailable", "down"));
        return response(200).json({ lines: lines(tail === "200" ? 301 : 1, Number(tail)) });
      }),
    );
    render(<DockerPanel />);
    const row = await screen.findByRole("article", { name: "容器 reader" });
    fireEvent.click(within(row).getByRole("button", { name: "查看 reader 的日志" }));
    const log = await screen.findByRole("log", { name: "reader 日志" });
    await waitFor(() => expect(log).toHaveTextContent("line 301"));
    const follow = screen.getByRole("button", { name: "自动刷新" });
    if (follow.getAttribute("aria-pressed") === "true") fireEvent.click(follow);
    const tail = screen.getByRole("combobox", { name: "读取行数" });
    fireEvent.change(tail, { target: { value: "500" } });
    await screen.findByText("共 500 行");
    expect(within(log).getByText("line 1")).toBeVisible();
    fireEvent.change(tail, { target: { value: "200" } });
    await screen.findByText("共 200 行", {}, { timeout: 700 });
    expect(within(log).queryByText("line 1")).toBeNull();
    expect(reads.at(-1)).toBe("200");

    // The exported file matches the current verified scope, not the previous
    // larger selection. The anchor click is intercepted; no real download.
    URL.createObjectURL ??= () => "blob:test";
    URL.revokeObjectURL ??= () => {};
    const exported = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:log");
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    fireEvent.click(screen.getByRole("button", { name: "下载日志" }));
    expect(exported).toHaveBeenCalledTimes(1);
    const blob = exported.mock.calls[0][0] as Blob;
    const content =
      "text" in blob
        ? await blob.text()
        : await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result));
            reader.onerror = () => reject(reader.error);
            reader.readAsText(blob);
          });
    expect(content.split("\n").filter(Boolean)).toHaveLength(200);
    expect(content).not.toContain("\tline 1\n");
    expect(content).toContain("\tline 301\n");

    fail200 = true;
    fireEvent.click(screen.getByRole("button", { name: "刷新日志" }));
    await screen.findByText("无法读取日志");
    expect(screen.getByText("共 200 行")).toBeVisible();
    expect(within(log).queryByText("line 1")).toBeNull();
    fireEvent.change(tail, { target: { value: "500" } });
    await screen.findByText("共 500 行");
    expect(screen.queryByText("无法读取日志")).toBeNull();
  });

  it("does not present another tail's lines as the current selection if the new read fails", async () => {
    let twoHundredReads = 0;
    server.use(
      ...appsHandlers(() => []),
      http.get("/api/v1/containers", ({ response }) => response(200).json(inventory)),
      http.get("/api/v1/containers/{containerId}/logs", ({ request, response }) => {
        const tail = new URL(request.url).searchParams.get("tail");
        if (tail === "200" && ++twoHundredReads > 1)
          return response(503).json(apiError("containers_unavailable", "down"));
        return response(200).json({ lines: tail === "500" ? lines(1, 500) : lines(301, 200) });
      }),
    );
    render(<DockerPanel />);
    const row = await screen.findByRole("article", { name: "容器 reader" });
    fireEvent.click(within(row).getByRole("button", { name: "查看 reader 的日志" }));
    await screen.findByText("共 200 行");
    const follow = screen.getByRole("button", { name: "自动刷新" });
    if (follow.getAttribute("aria-pressed") === "true") fireEvent.click(follow);
    const tail = screen.getByRole("combobox", { name: "读取行数" });
    fireEvent.change(tail, { target: { value: "500" } });
    await screen.findByText("共 500 行");
    fireEvent.change(tail, { target: { value: "200" } });
    await screen.findByText("无法读取日志");
    expect(screen.queryByText("共 500 行")).toBeNull();
    expect(screen.getByRole("button", { name: "下载日志" })).toBeDisabled();
  });

  it("keeps a retained line in the viewport when an automatic tail refresh expires older lines", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    let reads = 0;
    server.use(
      ...appsHandlers(() => []),
      http.get("/api/v1/containers", ({ response }) => response(200).json(inventory)),
      http.get("/api/v1/containers/{containerId}/logs", ({ response }) =>
        response(200).json({ lines: lines(++reads === 1 ? 1 : 11, 200) }),
      ),
    );
    render(<DockerPanel />);
    const row = await screen.findByRole("article", { name: "容器 reader" });
    fireEvent.click(within(row).getByRole("button", { name: "查看 reader 的日志" }));
    const log = await screen.findByRole("log", { name: "reader 日志" });
    await within(log).findByText("line 1");

    const { offset } = geometry(log);
    log.scrollTop = offset(40) + 7;
    fireEvent.scroll(log);
    const line41 = within(log).getByText("line 41").parentElement!;
    expect(line41.getBoundingClientRect().top).toBe(93);
    await act(async () => vi.advanceTimersByTime(3_000));
    await within(log).findByText("line 210");
    const retained = within(log).getByText("line 41").parentElement!;
    expect(retained.getBoundingClientRect().top).toBe(93);
  });
  it("preserves paused filtered logs and their reading position across inventory updates", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    let inventories = 0;
    let reads = 0;
    server.use(
      ...appsHandlers(() => []),
      http.get("/api/v1/containers", ({ response }) =>
        response(200).json({
          ...inventory,
          containers: [{ ...example, status: `Up ${++inventories} hours` }],
        }),
      ),
      http.get("/api/v1/containers/{containerId}/logs", ({ response }) =>
        response(200).json({ lines: lines(++reads === 1 ? 1 : 11, 200) }),
      ),
    );
    render(<DockerPanel />);
    const row = await screen.findByRole("article", { name: "容器 reader" });
    fireEvent.click(within(row).getByRole("button", { name: "查看 reader 的日志" }));
    const log = await screen.findByRole("log", { name: "reader 日志" });
    await screen.findByText("共 200 行");
    const follow = screen.getByRole("button", { name: "自动刷新" });
    fireEvent.click(follow);
    expect(follow).toHaveAttribute("aria-pressed", "false");
    const filter = screen.getByRole("textbox", { name: "筛选日志" });
    fireEvent.change(filter, { target: { value: "line" } });
    filter.focus();
    const { offset } = geometry(log);
    log.scrollTop = offset(40) + 7;
    fireEvent.scroll(log);
    const anchor = () =>
      Array.from(log.children).find((child) => child.querySelector("span")?.textContent === "line 41");
    const before = anchor();
    expect(before?.getBoundingClientRect().top).toBe(93);
    const prior = log.scrollTop;
    await act(async () => vi.advanceTimersByTime(containerPollInterval));
    expect(await screen.findByText("已运行 2 小时")).toBeVisible();
    expect(reads).toBe(1);
    expect(filter).toHaveFocus();
    expect(filter).toHaveValue("line");
    expect(log.scrollTop).toBe(prior);
    expect(anchor()).toBe(before);
    fireEvent.click(screen.getByRole("button", { name: "刷新日志" }));
    await waitFor(() => expect(log).toHaveTextContent("line 210"));
    expect(anchor()?.getBoundingClientRect().top).toBe(93);
    expect(reads).toBe(2);
    fireEvent.change(filter, { target: { value: "line 210" } });
    expect(log.children).toHaveLength(1);
    expect(log).toHaveTextContent("line 210");
    expect(reads).toBe(2);
  });

  it("keeps an unverified paused tail failed across minimize/restore until explicit retry", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    let reads = 0;
    server.use(
      ...appsHandlers(() => []),
      http.get("/api/v1/containers", ({ response }) => response(200).json(inventory)),
      http.get("/api/v1/containers/{containerId}/logs", ({ response }) => {
        if (++reads <= 2) return response(503).json(apiError("containers_unavailable", "down"));
        return response(200).json({ lines: lines(301, 200) });
      }),
    );
    const { container: host } = render(
      <div data-window-id="docker">
        <DockerPanel />
      </div>,
    );
    const row = await screen.findByRole("article", { name: "容器 reader" });
    fireEvent.click(within(row).getByRole("button", { name: "查看 reader 的日志" }));
    await screen.findByText("无法读取日志");
    fireEvent.click(screen.getByRole("button", { name: "自动刷新" }));
    const frame = host.firstElementChild!;
    await act(async () => frame.setAttribute("hidden", ""));
    await act(async () => vi.advanceTimersByTime(30_000));
    await act(async () => frame.removeAttribute("hidden"));
    await act(async () => vi.advanceTimersByTime(30_000));
    expect(reads).toBe(1);
    expect(screen.getByText("无法读取日志")).toBeVisible();
    expect(screen.getByRole("button", { name: "下载日志" })).toBeDisabled();
    const refresh = screen.getByRole("button", { name: "刷新日志" });
    fireEvent.click(refresh);
    await waitFor(() => expect(reads).toBe(2));
    await waitFor(() => expect(refresh).toBeEnabled());
    expect(screen.getByText("无法读取日志")).toBeVisible();
    fireEvent.click(refresh);
    await screen.findByText("共 200 行");
    expect(screen.queryByText("无法读取日志")).toBeNull();
    expect(reads).toBe(3);
  });

  it("retires a held larger tail when another tail is selected", async () => {
    const hold = deferred();
    let held: AbortSignal | undefined;
    server.use(
      ...appsHandlers(() => []),
      http.get("/api/v1/containers", ({ response }) => response(200).json(inventory)),
      http.get("/api/v1/containers/{containerId}/logs", async ({ request, response }) => {
        if (new URL(request.url).searchParams.get("tail") === "500") {
          held = request.signal;
          await hold.promise;
          return response(200).json({ lines: lines(1, 500) });
        }
        return response(200).json({ lines: lines(301, 200) });
      }),
    );
    try {
      render(<DockerPanel />);
      const row = await screen.findByRole("article", { name: "容器 reader" });
      fireEvent.click(within(row).getByRole("button", { name: "查看 reader 的日志" }));
      await screen.findByText("共 200 行");
      fireEvent.click(screen.getByRole("button", { name: "自动刷新" }));
      const tail = screen.getByRole("combobox", { name: "读取行数" });
      fireEvent.change(tail, { target: { value: "500" } });
      await expect.poll(() => held).toBeDefined();
      expect(screen.queryByText("共 200 行")).toBeNull();
      expect(screen.getByRole("button", { name: "下载日志" })).toBeDisabled();
      fireEvent.change(tail, { target: { value: "200" } });
      await expect.poll(() => held?.aborted).toBe(true);
      await screen.findByText("共 200 行");
      await act(async () => hold.resolve());
      expect(screen.queryByText("共 500 行")).toBeNull();
    } finally {
      hold.resolve();
    }
  });

  it.each(["expired", "duplicate", "pinned"] as const)("does not invent an anchor for %s scrolling", async (mode) => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    let reads = 0;
    server.use(
      ...appsHandlers(() => []),
      http.get("/api/v1/containers", ({ response }) => response(200).json(inventory)),
      http.get("/api/v1/containers/{containerId}/logs", ({ response }) => {
        const batch = lines(++reads === 1 ? 1 : 11, 200);
        if (mode === "duplicate") batch[90] = { ...batch[reads === 1 ? 40 : 30] };
        return response(200).json({ lines: batch });
      }),
    );
    render(<DockerPanel />);
    const row = await screen.findByRole("article", { name: "容器 reader" });
    fireEvent.click(within(row).getByRole("button", { name: "查看 reader 的日志" }));
    const log = await screen.findByRole("log", { name: "reader 日志" });
    await within(log).findByText("line 1");
    const { offset } = geometry(log);
    const before = mode === "pinned" ? log.scrollHeight - log.clientHeight : offset(mode === "expired" ? 4 : 40) + 7;
    log.scrollTop = before;
    fireEvent.scroll(log);
    await act(async () => vi.advanceTimersByTime(3_000));
    await within(log).findByText("line 210");
    expect(log.scrollTop).toBe(mode === "pinned" ? log.scrollHeight : before);
  });
});
