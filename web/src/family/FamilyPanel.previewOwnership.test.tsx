import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import { session } from "../test/fixtures";
import { familyHandlers, familyRecord } from "../test/handlers/family";
import { http, server } from "../test/server";
import { fixToday } from "../test/today";
import { FamilyPanel } from "./FamilyPanel";

fixToday();
beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  globalThis.IntersectionObserver ??= class {
    readonly root = null;
    readonly rootMargin = "";
    readonly thresholds = [];
    readonly scrollMargin = "";
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() {
      return [];
    }
  };
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.releasePointerCapture ??= () => undefined;
  Element.prototype.scrollIntoView ??= () => undefined;
});

const getRandomValues = crypto.getRandomValues.bind(crypto);
beforeEach(() => {
  vi.stubGlobal("crypto", { getRandomValues });
  setSession(session({ id: "user:mom", username: "mom", role: "member" }, { expiresAt: "2026-11-01T00:00:00Z" }));
  server.use(...familyHandlers({ records: [] }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function traceURLs() {
  const live = new Set<string>();
  const retired = new Set<string>();
  const repeated: string[] = [];
  let sequence = 0;
  const create = vi.fn((_file: Blob) => {
    const url = `blob:preview-${++sequence}`;
    live.add(url);
    return url;
  });
  const revoke = vi.fn((url: string) => {
    if (!live.delete(url)) repeated.push(url);
    retired.add(url);
  });
  vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: create, revokeObjectURL: revoke }));
  return { create, revoke, live, retired, repeated };
}

function photo(name: string) {
  return new File(["synthetic still"], name, { type: "image/jpeg" });
}

function audio(name: string) {
  return new File(["synthetic audio"], name, { type: "audio/wav" });
}

async function setup(strict = false) {
  const urls = traceURLs();
  const panel = <FamilyPanel userId="user:mom" onShowPhoto={vi.fn()} />;
  const mounted = render(strict ? <StrictMode>{panel}</StrictMode> : panel);
  const user = userEvent.setup();
  const side = await screen.findByRole("complementary", { name: "小米粒的资料" });
  const dropChannel = async (files: File[], kind: "照片视频" | "录音") => {
    const dataTransfer = { files, types: ["Files"] };
    fireEvent.dragEnter(side.parentElement!, { dataTransfer });
    fireEvent.drop(side.parentElement!, { dataTransfer });
    return screen.findByRole("dialog", { name: `记录${kind}` });
  };
  const journal = async () => {
    await user.click(within(side).getByRole("button", { name: "日志" }));
    return screen.findByRole("dialog", { name: "记录日志" });
  };
  const close = async (dialog: HTMLElement) => {
    await user.click(within(dialog).getByRole("button", { name: "关闭" }));
    const confirm = await screen.findByRole("alertdialog", { name: "放弃未保存的内容？" });
    await user.click(within(confirm).getByRole("button", { name: "放弃" }));
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
  };
  return { urls, mounted, user, side, dropChannel, journal, close };
}

function add(dialog: HTMLElement, files: File[]) {
  fireEvent.drop(within(dialog).getByRole("button", { name: /选择或拖入文件|添加文件/ }), {
    dataTransfer: { files, types: ["Files"] },
  });
}
function removeButton(dialog: HTMLElement, name: string) {
  return within(dialog).getByRole("button", { name: `移除 ${name}` });
}
function src(dialog: HTMLElement, name: string) {
  return removeButton(dialog, name).parentElement!.querySelector("img")?.getAttribute("src");
}
function mediaSrc(dialog: HTMLElement) {
  return dialog.querySelector("audio")?.getAttribute("src");
}

it("retires one removed photo immediately, retaining other preview identities and a fresh re-add", async () => {
  const fx = await setup();
  const dialog = await fx.journal();
  const a = photo("keep-a.jpg");
  const b = photo("remove-b.jpg");
  const c = photo("keep-c.jpg");
  add(dialog, [a, b, c]);
  await waitFor(() => expect(fx.urls.live.size).toBe(3));
  const first = src(dialog, a.name)!;
  const removed = src(dialog, b.name)!;
  const third = src(dialog, c.name)!;
  expect(fx.urls.live).toEqual(new Set([first, removed, third]));

  await fx.user.click(removeButton(dialog, b.name));
  expect(within(dialog).queryByRole("button", { name: `移除 ${b.name}` })).toBeNull();
  expect(fx.urls.live).toEqual(new Set([first, third]));
  expect(fx.urls.revoke).toHaveBeenCalledWith(removed);
  add(dialog, [b]);
  const addedAgain = src(dialog, b.name)!;
  expect(addedAgain).not.toBe(removed);
  expect(fx.urls.live).toEqual(new Set([first, third, addedAgain]));
  await fx.user.type(within(dialog).getByRole("textbox", { name: "内容" }), "合成草稿");
  expect(src(dialog, a.name)).toBe(first);
  expect(src(dialog, c.name)).toBe(third);
  expect(src(dialog, b.name)).toBe(addedAgain);
  await fx.close(dialog);
  expect(fx.urls.live.size).toBe(0);
  expect(fx.urls.repeated).toEqual([]);
});

it("repeated ordinary photo removal followed by dirty discard releases every allocated URL", async () => {
  const fx = await setup();
  const keep = photo("kept.jpg");
  const dialog = await fx.dropChannel([keep], "照片视频");
  const stable = src(dialog, keep.name)!;
  for (let cycle = 0; cycle < 4; cycle++) {
    const files = [
      photo(`temporary-${cycle}-a.jpg`),
      photo(`temporary-${cycle}-b.jpg`),
      photo(`temporary-${cycle}-c.jpg`),
    ];
    add(dialog, files);
    for (const file of files) fireEvent.click(removeButton(dialog, file.name));
  }
  expect(src(dialog, keep.name)).toBe(stable);
  expect(fx.urls.create).toHaveBeenCalledTimes(13);
  await fx.close(dialog);
  expect(fx.urls.live.size).toBe(0);
  expect(fx.urls.retired.size).toBe(13);
  expect(fx.urls.repeated).toEqual([]);
});

it("a cold dropped photo draft in StrictMode displays only live previews and retires them on close", async () => {
  const fx = await setup(true);
  const files = [photo("cold-a.jpg"), photo("cold-b.jpg"), photo("cold-c.jpg")];
  const dialog = await fx.dropChannel(files, "照片视频");
  const sources = files.map((file) => src(dialog, file.name)!);
  expect(sources.every(Boolean)).toBe(true);
  expect(fx.urls.live).toEqual(new Set(sources));
  expect(fx.urls.live.size).toBe(3);
  await fx.close(dialog);
  expect(fx.urls.live.size).toBe(0);
  expect(fx.urls.repeated).toEqual([]);
});

it("a cold synthetic audio file draft in StrictMode retains its active URL, and reselect releases it", async () => {
  const fx = await setup(true);
  const first = audio("first.wav");
  const second = audio("second.wav");
  const dialog = await fx.dropChannel([first], "录音");
  const firstSrc = mediaSrc(dialog)!;
  expect(firstSrc).toBeTruthy();
  expect(fx.urls.live).toEqual(new Set([firstSrc]));
  await fx.user.click(within(dialog).getByRole("button", { name: "重新选择" }));
  expect(dialog.querySelector("audio")).toBeNull();
  expect(fx.urls.live.size).toBe(0);
  const input = dialog.querySelector<HTMLInputElement>("input[type=file]")!;
  fireEvent.change(input, { target: { files: [second] } });
  const secondSrc = mediaSrc(dialog)!;
  expect(secondSrc).toBeTruthy();
  expect(secondSrc).not.toBe(firstSrc);
  expect(fx.urls.live).toEqual(new Set([secondSrc]));
  await fx.close(dialog);
  expect(fx.urls.live.size).toBe(0);
  expect(fx.urls.repeated).toEqual([]);
});

it("ordinary audio file reselect without StrictMode preserves only the selected file's URL", async () => {
  const fx = await setup();
  const dialog = await fx.dropChannel([audio("ordinary.wav")], "录音");
  const original = mediaSrc(dialog)!;
  expect(fx.urls.live).toEqual(new Set([original]));
  await fx.user.click(within(dialog).getByRole("button", { name: "重新选择" }));
  expect(fx.urls.live.size).toBe(0);
  fireEvent.change(dialog.querySelector<HTMLInputElement>("input[type=file]")!, {
    target: { files: [audio("replacement.wav")] },
  });
  const current = mediaSrc(dialog)!;
  expect(fx.urls.live).toEqual(new Set([current]));
  expect(current).not.toBe(original);
  await fx.close(dialog);
  expect(fx.urls.live.size).toBe(0);
  expect(fx.urls.repeated).toEqual([]);
});

it("keeps an oversized cold draft intact, blocks save before sharing a file, and permits exactly 200", async () => {
  const read = vi.fn();
  const fx = await setup();
  // Empty synthetic library result deliberately stops before any upload.
  server.use(
    http.get("/api/v1/photos/libraries", ({ response }) => {
      read();
      return response(200).json({ items: [] });
    }),
  );
  const files = Array.from({ length: 201 }, (_, i) => photo(`oversized-${i}.jpg`));
  const dialog = await fx.dropChannel(files, "照片视频");
  expect(within(dialog).getAllByRole("button", { name: /^移除 oversized-/ })).toHaveLength(201);
  const save = within(dialog).getByRole("button", { name: "保存" });
  expect(save).toBeDisabled();
  expect(within(dialog).getByText(/每次最多选择 200 张.*201 张/)).toBeVisible();
  fireEvent.click(save);
  expect(read).not.toHaveBeenCalled();

  await fx.user.click(removeButton(dialog, files.at(-1)!.name));
  expect(within(dialog).getAllByRole("button", { name: /^移除 oversized-/ })).toHaveLength(200);
  expect(save).toBeEnabled();
  expect(within(dialog).queryByText(/每次最多选择 200 张/)).toBeNull();
  await fx.user.click(save);
  expect(await within(dialog).findByText("找不到共享图库，暂时不能添加照片。")).toBeVisible();
  expect(read).toHaveBeenCalledTimes(1);
  await fx.close(dialog);
  expect(fx.urls.live.size).toBe(0);
});

it("shows the selection limit after adding another local batch without truncating any chosen files", async () => {
  const fx = await setup();
  const files = Array.from({ length: 199 }, (_, i) => photo(`entry-${i}.jpg`));
  const dialog = await fx.dropChannel(files, "照片视频");
  const save = within(dialog).getByRole("button", { name: "保存" });
  expect(save).toBeEnabled();
  add(dialog, [photo("entry-extra-a.jpg"), photo("entry-extra-b.jpg")]);
  expect(within(dialog).getAllByRole("button", { name: /^移除 entry-/ })).toHaveLength(201);
  expect(save).toBeDisabled();
  expect(within(dialog).getByText(/每次最多选择 200 张.*201 张/)).toBeVisible();
  await fx.user.click(removeButton(dialog, "entry-extra-b.jpg"));
  expect(save).toBeEnabled();
  expect(removeButton(dialog, "entry-extra-a.jpg")).toBeVisible();
  await fx.close(dialog);
});

it("does not impose a new selection limit on an unchanged legacy record's visible photo list", async () => {
  // This synthetic legacy response is defensive coverage; ordinary new
  // server writes enforce the request bound and cannot create it.
  const original = familyRecord({
    authorId: "user:mom",
    authorName: "mom",
    photos: Array.from({ length: 201 }, (_, i) => ({ assetId: `existing-${i}`, role: "album" as const, video: false })),
  });
  server.use(...familyHandlers({ records: [original] }));
  const fx = await setup();
  await fx.user.click(await screen.findByRole("button", { name: "更多操作" }));
  await fx.user.click(await screen.findByRole("menuitem", { name: "编辑" }));
  const dialog = await screen.findByRole("dialog", { name: "编辑日志" });
  await fx.user.type(within(dialog).getByRole("textbox", { name: "内容" }), " 补充");
  expect(within(dialog).getByRole("button", { name: "保存" })).toBeEnabled();
  expect(within(dialog).queryByText(/每次最多选择 200 张/)).toBeNull();
  await fx.close(dialog);
});
