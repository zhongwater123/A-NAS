import { onlineManager } from "@tanstack/react-query";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse } from "msw";
import { describe, expect, it, vi } from "vitest";

import type { FileEntry } from "../api.generated";
import { deferred } from "../test/deferred";
import { downloads, entry } from "../test/handlers/files";
import { http, server } from "../test/server";
import { button, details, names, openFiles, refusal, row, selected, setupFilePanel } from "./testFilePanel";

// The viewer over the list, and the preview in the details pane.

setupFilePanel();

const picture = entry("a.jpg", { sizeBytes: 20 * 1024 ** 2 });
const heic = entry("b.heic");
const pdf = entry("c.pdf");
const text = entry("d.txt");
const archive = entry("e.zip");
const inline = ({ name }: FileEntry) => `/api/v1/files/file%3A${name}/content?disposition=inline`;
const rendered = ({ name, modifiedAt, sizeBytes }: FileEntry) =>
  `/api/v1/files/file%3A${name}/preview?size=preview&v=${encodeURIComponent(`${modifiedAt}:${sizeBytes}`)}`;
const viewer = (name?: string) => screen.getByRole("dialog", { name: name ? `预览 ${name}` : /^预览/ });
const noViewer = () => expect(screen.queryByRole("dialog", { name: /^预览/ })).toBeNull();

// open also answers downloads, and returns what was asked for and handed to the browser.
function open(entries: FileEntry[], content?: string) {
  const files = openFiles(entries, { text: content });
  const { sent, handler } = downloads(entries);
  server.use(handler);
  const handedOver = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  const view = async (name: string) => {
    await files.user.dblClick(await row(name));
    return within(viewer(name));
  };
  // replace gives a file another version, which the list then shows.
  const replace = async (from: FileEntry, to: FileEntry) => {
    files.nas.entries.splice(files.nas.entries.indexOf(from), 1, to);
    const old = await row(from.name);
    fireEvent.click(button("刷新文件列表"));
    await waitFor(() => expect(old).not.toBeInTheDocument());
    await row(to.name);
  };
  return { ...files, sent, handedOver, view, replace };
}

describe("the viewer", () => {
  it("shows pictures, PDFs and texts in place, one after another, and downloads only when asked", async () => {
    const { user, view, sent, handedOver } = open([picture, heic, pdf, text, archive], "一行字");
    expect(await row(picture.name)).toHaveTextContent("双击预览");
    const first = await view(picture.name);
    expect(viewer()).toHaveFocus();
    expect(first.getByText("20.0 MiB · 1 / 4")).toBeVisible();
    expect(first.getByRole("img", { name: picture.name })).toHaveAttribute("src", inline(picture));
    expect(first.getByRole("link", { name: "在新标签页打开" })).toHaveAttribute("href", inline(picture));
    await user.keyboard("{ArrowRight}");
    expect(within(viewer(heic.name)).getByRole("img")).toHaveAttribute("src", rendered(heic));
    // The buttons of a PDF are others, and the keys go on working after each.
    await user.click(button("下一个"));
    expect(viewer(pdf.name)).toHaveFocus();
    expect(viewer().querySelector("iframe")).toHaveAttribute("src", inline(pdf));
    expect(within(viewer()).queryByRole("status")).toBeNull();
    // In a PDF the arrows are its own.
    await user.keyboard("{ArrowRight}");
    expect(viewer(pdf.name)).toBeVisible();
    await user.click(button("下一个"));
    expect(viewer(text.name)).toHaveFocus();
    const shown = await screen.findByRole("region", { name: "d.txt 的内容" });
    expect(shown).toHaveTextContent("一行字");
    // The server sends text only as a download, so no new tab is offered.
    expect(within(viewer()).queryByRole("link")).toBeNull();
    shown.focus();
    await user.keyboard("{ArrowRight}");
    expect(viewer(picture.name)).toHaveFocus();
    await user.keyboard("{ArrowLeft}{ArrowLeft}");
    expect(viewer(pdf.name)).toBeVisible();
    await user.click(button("上一个"));
    expect(sent).toEqual([]);
    await user.click(within(viewer(heic.name)).getByRole("button", { name: "下载" }));
    await waitFor(() => expect(sent).toEqual([[heic.id]]));
    await user.keyboard("{Escape}");
    noViewer();
    expect(selected()).toEqual([heic.name]);

    fireEvent.contextMenu(await row(picture.name));
    await user.click(screen.getByRole("menuitem", { name: "下载" }));
    await waitFor(() => expect(sent).toEqual([[heic.id], [picture.id]]));
    // A right click is no long press: a double click after it still opens, and does not select.
    expect(await row(archive.name)).toHaveTextContent("双击下载");
    await user.dblClick(await row(archive.name));
    await waitFor(() => expect(sent).toEqual([[heic.id], [picture.id], [archive.id]]));
    noViewer();
    await waitFor(() => expect(handedOver).toHaveBeenCalledTimes(3));
  });

  it("shows a picture as large as it is, and the next one to fit the window again", async () => {
    const { user, view } = open([picture, heic]);
    const shown = await view(picture.name);
    const image = shown.getByRole("img");
    expect(shown.getByRole("status")).toHaveTextContent("正在载入 · 20.0 MiB");
    Object.defineProperties(image, { naturalWidth: { value: 4000 }, naturalHeight: { value: 3000 } });
    fireEvent.load(image);
    expect(shown.queryByRole("status")).toBeNull();
    expect(shown.getByText("20.0 MiB · 4000 × 3000 · 1 / 2")).toBeVisible();
    await user.click(image);
    await user.click(shown.getByRole("button", { name: "适合窗口" }));
    await user.click(shown.getByRole("button", { name: "实际大小" }));
    expect(shown.getByRole("button", { name: "适合窗口" })).toHaveFocus();
    await user.keyboard("{ArrowRight}");
    // That button is gone until the next picture is there, and the keys go on working.
    expect(viewer(heic.name)).toHaveFocus();
    expect(within(viewer()).getByText("12 B · 2 / 2")).toBeVisible();
    fireEvent.load(within(viewer()).getByRole("img"));
    expect(button("实际大小")).toBeVisible();
    await user.click(button("关闭预览"));
    noViewer();
  });

  it("says that a picture cannot be shown, offers the download and tries the next version", async () => {
    const { user, view, sent, replace } = open([heic]);
    const shown = await view(heic.name);
    fireEvent.error(shown.getByRole("img"));
    expect(shown.getByRole("alert")).toHaveTextContent("无法预览这张图片");
    await user.click(within(shown.getByRole("alert")).getByRole("button", { name: "下载" }));
    await waitFor(() => expect(sent).toEqual([[heic.id]]));
    const next = { ...heic, sizeBytes: 13 };
    await replace(heic, next);
    expect(shown.queryByRole("alert")).toBeNull();
    expect(shown.getByRole("img")).toHaveAttribute("src", rendered(next));
  });

  it("keeps Tab inside, and gives the focus back to the row it was opened from", async () => {
    const { user } = open([picture]);
    const from = await row(picture.name);
    await user.click(from);
    await user.keyboard("{Enter}");
    const controls = ["在新标签页打开", "下载", "关闭预览", "在新标签页打开"];
    for (const name of controls) {
      await user.tab();
      expect(document.activeElement).toHaveAccessibleName(name);
    }
    await user.tab({ shift: true });
    expect(button("关闭预览")).toHaveFocus();
    await user.keyboard("{Escape}");
    noViewer();
    expect(from).toHaveFocus();
  });

  it("closes on a click beside the text, not when a selection ends or begins there or a key extends it", async () => {
    const { view } = open([text, entry("e.txt")], "一行字");
    const shown = await (await view(text.name)).findByRole("region");
    const beside = shown.parentElement!;
    // Not prevented, a key does what the browser does with it.
    for (const held of [{ shiftKey: true }, { ctrlKey: true }, { altKey: true }, { metaKey: true }])
      expect(fireEvent.keyDown(shown, { key: "ArrowRight", ...held })).toBe(true);
    const press = (from: Element, start: number, to: Element, end: number) => {
      fireEvent.mouseDown(from, { clientX: start });
      fireEvent.mouseUp(to, { clientX: end });
      // The browser sends the click to what both ends have in common.
      fireEvent.click(from === to ? from : beside, { clientX: end });
    };
    press(shown, 400, beside, 780);
    press(beside, 20, shown, 400);
    press(beside, 20, beside, 780);
    press(shown, 400, shown, 400);
    expect(viewer(text.name)).toBeVisible();
    press(beside, 20, beside, 21);
    noViewer();
  });
});

describe("the details pane", () => {
  it("previews a picture, which opens larger, a video and a PDF", async () => {
    const video = entry("f.mp4");
    const { user } = open([heic, pdf, video]);
    const preview = (name: string) => details().getByRole("img", { name: `${name} 的预览` });
    await user.click(await row(video.name));
    expect(preview(video.name)).toHaveAttribute("src", rendered(video));
    fireEvent.error(preview(video.name));
    expect(details().queryByRole("img")).toBeNull();
    await user.click(await row(pdf.name));
    expect(details().getByTitle("c.pdf 的预览")).toHaveAttribute("src", inline(pdf));
    await user.click(await row(heic.name));
    expect(preview(heic.name)).toHaveAttribute("src", rendered(heic));
    await user.click(details().getByRole("button", { name: "预览 b.heic" }));
    expect(viewer(heic.name)).toBeVisible();
  });

  it("shows its icon for a picture that fails, until there is another version", async () => {
    const { user, replace } = open([heic]);
    await user.click(await row(heic.name));
    fireEvent.error(details().getByRole("img"));
    expect(details().queryByRole("img")).toBeNull();
    const next = { ...heic, sizeBytes: 13 };
    await replace(heic, next);
    expect(details().getByRole("img")).toHaveAttribute("src", rendered(next));
  });
});

describe("the text of a file", () => {
  const tooLarge = "文本超过 1 MiB，请下载后查看完整内容。";
  const maxBytes = 1024 * 1024;
  const shown = () => screen.getByRole("complementary", { name: "详细信息" }).querySelector("pre");
  // stream sends a body in pieces, and without its length unless headers has it.
  const stream = (body: Uint8Array, headers?: HeadersInit) =>
    new HttpResponse(
      new ReadableStream({
        start(controller) {
          controller.enqueue(body.slice(0, 1));
          controller.enqueue(body.slice(1));
          controller.close();
        },
      }),
      { headers },
    );
  const serveContent = (answer: (fileId: string) => Response | Promise<Response>) =>
    server.use(
      http.get("/api/v1/files/{fileId}/content", async ({ params, response }) =>
        response.untyped(await answer(params.fileId)),
      ),
    );

  it.each<{ what: string; bytes: number[] | Uint8Array; read: string }>([
    { what: "an empty file", bytes: [], read: "" },
    { what: "UTF-8 with a byte order mark", bytes: [0xef, 0xbb, 0xbf, 0xe4, 0xbd, 0xa0], read: "你" },
    // As Excel in Chinese Windows writes it.
    { what: "GBK", bytes: [0xd0, 0xe8, 0xc7, 0xf3], read: "需求" },
    { what: "exactly 1 MiB", bytes: new Uint8Array(maxBytes).fill(0x61), read: "a".repeat(maxBytes) },
  ])("is read whole: $what", async ({ bytes, read }) => {
    const { user } = open([{ ...text, sizeBytes: bytes.length }]);
    serveContent(() => stream(Uint8Array.from(bytes), { "Content-Length": String(bytes.length) }));
    await user.click(await row(text.name));
    await waitFor(() => expect(shown()?.textContent === read).toBe(true));
  });

  it.each([
    { why: "it is listed as too large", sizeBytes: maxBytes + 1, body: Uint8Array.of(0x61), said: tooLarge },
    { why: "it grew since it was listed", sizeBytes: 12, body: new Uint8Array(maxBytes + 1), said: tooLarge },
    {
      why: "its encoding is not known",
      sizeBytes: 12,
      body: Uint8Array.of(0x61, 0xff, 0xff),
      said: "无法识别文本的编码，请下载后打开。",
    },
  ])("is not shown in part when $why, and can be downloaded", async ({ sizeBytes, body, said }) => {
    const { user, sent, view } = open([{ ...text, sizeBytes }]);
    serveContent(() => stream(body));
    await user.click(await row(text.name));
    expect(await details().findByText(said)).toBeVisible();
    expect(shown()).toBeNull();
    expect(screen.queryByRole("button", { name: "重试文本预览" })).toBeNull();
    const alert = await (await view(text.name)).findByRole("alert");
    expect(alert).toHaveTextContent(`无法预览这个文件${said}下载`);
    expect(sent).toEqual([]);
    await user.click(within(alert).getByRole("button", { name: "下载" }));
    await waitFor(() => expect(sent).toEqual([[text.id]]));
  });

  it("is not read to its end when the NAS says that it is too large", async () => {
    const { user } = open([text]);
    const start = (controller: ReadableStreamDefaultController) => controller.enqueue(Uint8Array.of(0x61));
    const cancel = vi.fn();
    const headers = { "Content-Length": String(maxBytes + 1) };
    serveContent(() => new HttpResponse(new ReadableStream({ start, cancel }), { headers }));
    await user.click(await row(text.name));
    expect(await details().findByText(tooLarge)).toBeVisible();
    await waitFor(() => expect(cancel).toHaveBeenCalledOnce());
  });

  it.each([
    { answer: () => refusal(503, "request_failed"), said: "服务暂时不可用，请稍后重试", again: true },
    { answer: () => HttpResponse.error(), said: "网络连接中断，请检查网络后重试", again: true },
    { answer: () => refusal(404, "not_found"), said: "请求失败，请稍后重试", again: false },
    { answer: () => refusal(403, "forbidden"), said: "请求失败，请稍后重试", again: false },
    // Part of a file that nobody asked for in parts.
    { answer: () => new HttpResponse("部分", { status: 206 }), said: "请求失败，请稍后重试", again: false },
  ])("says why it could not be read, and is read again when that may help: $said, $again", async (given) => {
    const { user } = open([text]);
    let answer = given.answer;
    serveContent(() => answer());
    await user.click(await row(text.name));
    expect(await details().findByText(given.said)).toBeVisible();
    expect(shown()).toBeNull();
    const retry = screen.queryByRole("button", { name: "重试文本预览" });
    if (!given.again) return expect(retry).toBeNull();
    const second = deferred<Response>();
    answer = () => second.promise as never;
    retry!.focus();
    await user.keyboard("{Enter}");
    expect(await details().findByText("正在重试文本预览…")).toBeVisible();
    expect(retry).toHaveAttribute("aria-disabled", "true");
    second.resolve(new HttpResponse("恢复后的文本"));
    await waitFor(() => expect(shown()?.textContent).toBe("恢复后的文本"));
    // The button is gone, and the focus stays in the pane.
    expect(shown()).toHaveFocus();
  });

  it("is that of the file selected last, over the LAN although the browser is offline", async () => {
    const other = entry("e.txt");
    const { user } = open([text, other]);
    const held = deferred<Response>();
    serveContent((fileId) => (fileId === text.id ? held.promise : new HttpResponse("后选的")));
    onlineManager.setOnline(false);
    try {
      await user.click(await row(text.name));
      await user.click(await row(other.name));
      await waitFor(() => expect(shown()?.textContent).toBe("后选的"));
      await act(async () => held.resolve(new HttpResponse("先选的")));
      expect(shown()?.textContent).toBe("后选的");
      expect(names()).toEqual([text.name, other.name]);
    } finally {
      onlineManager.setOnline(true);
    }
  });
});
