import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { FamilyAlbumPage, FamilyAlbumPhoto } from "../api.generated";
import { familyBaby, familyCatalog, familyHandlers, familyOverview, familyRecord } from "../test/handlers/family";
import { asset } from "../test/handlers/photos";
import { apiError, http, server } from "../test/server";
import { Album } from "./Album";
import { type Family, FamilyContext } from "./context";
import { Drafts } from "./drafts";
import { FamilyPanel } from "./FamilyPanel";

const albumPath = "/api/v1/family/babies/{babyId}/album";
const photo = (id: string, monthOfLife = 7): FamilyAlbumPhoto => ({
  assetId: id,
  recordId: `record-${id}`,
  monthOfLife,
  video: false,
});
const page = (ids: string[], next?: string): FamilyAlbumPage => ({ photos: ids.map((id) => photo(id)), next });
const temporarilyUnavailable = apiError("family_unavailable");
const retryAlbum = "重试读取云相册";
const retryMore = "重试读取更多照片";
const tiles = () => screen.queryAllByRole("button", { name: "查看这张照片" });
const tileIds = () => tiles().map((tile) => tile.querySelector("img")?.getAttribute("src")?.split("/").at(-2));

function heldResponse() {
  let release: (response: Response) => void = () => undefined;
  const pending = new Promise<Response>((resolve) => {
    release = resolve;
  });
  let signal: AbortSignal | undefined;
  return {
    wait: (request: Request) => {
      signal = request.signal;
      return pending;
    },
    release,
    get aborted() {
      return signal?.aborted;
    },
  };
}

// jsdom has no viewport intersection. Model only the album's bottom edge;
// a new observation of an edge still in view also reports an intersection.
const observing = new Set<AlbumObserver>();
let edgeStaysInView = false;
let remainingAutoEntries = 0;
class AlbumObserver {
  readonly root = null;
  readonly rootMargin = "";
  readonly thresholds = [];
  private target?: Element;

  constructor(private notify: IntersectionObserverCallback) {}

  observe(target: Element) {
    if (!target.className.toString().includes("fc-album-end")) return;
    this.target = target;
    observing.add(this);
    if (edgeStaysInView && remainingAutoEntries > 0) {
      remainingAutoEntries -= 1;
      queueMicrotask(() => this.enter());
    }
  }
  enter() {
    if (this.target)
      this.notify(
        [{ target: this.target, isIntersecting: true } as IntersectionObserverEntry],
        this as unknown as IntersectionObserver,
      );
  }
  unobserve() {
    this.disconnect();
  }
  disconnect() {
    this.target = undefined;
    observing.delete(this);
  }
  takeRecords() {
    return [];
  }
}

async function reachBottom() {
  await waitFor(() => expect(observing.size).toBe(1));
  await act(async () => {
    for (const observer of observing) {
      observer.enter();
      observer.enter();
    }
  });
}

function stayAtBottom() {
  edgeStaysInView = true;
  // A broken observer loop may spin, but a unit test must not spin with it.
  remainingAutoEntries = 4;
}

function mountAlbum(version = 0) {
  const onShowPhoto = vi.fn();
  const toast = vi.fn();
  const family: Family = {
    drafts: new Drafts(),
    userId: "user:mom",
    overview: familyOverview(),
    catalog: familyCatalog,
    reload: async () => undefined,
    toast,
    prompt: async () => undefined,
    confirm: async () => false,
    container: { current: null },
    onShowPhoto,
  };
  const view = (v: number, babyId: string, userId: string) => (
    <FamilyContext value={{ ...family, userId }}>
      <Album baby={familyBaby({ id: babyId })} version={v} onAdd={vi.fn()} />
    </FamilyContext>
  );
  const panel = render(view(version, "baby_1", family.userId));
  return {
    onShowPhoto,
    toast,
    change: (v: number, babyId = "baby_1", userId = family.userId) => panel.rerender(view(v, babyId, userId)),
  };
}

function openFamily() {
  render(<FamilyPanel userId="user:mom" onShowPhoto={vi.fn()} />);
  return screen.findByRole("tab", { name: "相册" }).then((tab) => userEvent.click(tab));
}

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("IntersectionObserver", AlbumObserver);
  Element.prototype.scrollIntoView ??= () => undefined;
});
afterEach(() => {
  observing.clear();
  edgeStaysInView = false;
  remainingAutoEntries = 0;
  vi.unstubAllGlobals();
});

describe("Family Center cloud album reads", () => {
  it("offers a first-page GET retry from the cloud album tab and distinguishes a confirmed empty album", async () => {
    const cursors: string[] = [];
    server.use(
      ...familyHandlers(),
      http.get(albumPath, ({ request, response }) => {
        const cursor = new URL(request.url).searchParams.get("cursor") ?? "";
        cursors.push(cursor);
        return cursors.length === 1 ? response(503).json(temporarilyUnavailable) : response(200).json(page([]));
      }),
    );
    await openFamily();
    const retry = await screen.findByRole("button", { name: retryAlbum });
    expect(screen.queryByText("还没有照片视频")).toBeNull();
    expect(cursors).toEqual([""]);
    await userEvent.click(retry);
    expect(await screen.findByRole("heading", { name: "还没有照片视频" })).toBeVisible();
    expect(cursors).toEqual(["", ""]);
  });

  it("keeps loaded photos and retries exactly the failed tail after repeated visible edge reports", async () => {
    const cursors: string[] = [];
    const tail = heldResponse();
    let firstTail = true;
    server.use(
      http.get(albumPath, ({ request, response }) => {
        const cursor = new URL(request.url).searchParams.get("cursor") ?? "";
        cursors.push(cursor);
        if (!cursor) return response(200).json(page(["head"], "older"));
        if (firstTail) {
          firstTail = false;
          return tail.wait(request);
        }
        return response(200).json({ photos: [photo("head"), photo("older", 6)] });
      }),
    );
    const album = mountAlbum();
    await screen.findByRole("button", { name: "查看这张照片" });
    await reachBottom();
    await waitFor(() => expect(cursors).toEqual(["", "older"]));
    stayAtBottom();
    await act(async () => tail.release(HttpResponse.json(temporarilyUnavailable, { status: 503 })));
    const retry = await screen.findByRole("button", { name: retryMore });
    expect(retry).toBeEnabled();
    expect(tileIds()).toEqual(["head"]);
    expect(observing.size).toBe(0);
    expect(cursors).toEqual(["", "older"]);
    expect(album.toast).not.toHaveBeenCalled();
    fireEvent.click(retry);
    await waitFor(() => expect(tileIds()).toEqual(["head", "older"]));
    expect(cursors).toEqual(["", "older", "older"]);
    expect(screen.queryByRole("button", { name: retryMore })).toBeNull();
    expect(observing.size).toBe(0);
  });

  it("retires an in-flight tail and retries only the first page after a same-baby journal save", async () => {
    const cursors: string[] = [];
    const tail = heldResponse();
    const refresh = heldResponse();
    const writes = vi.fn();
    let head = 0;
    server.use(
      ...familyHandlers(),
      http.get(albumPath, ({ request, response }) => {
        const cursor = new URL(request.url).searchParams.get("cursor") ?? "";
        cursors.push(cursor);
        if (cursor === "old") return tail.wait(request);
        if (cursor === "new") return response(200).json(page(["fresh-older"]));
        head += 1;
        if (head === 1) return response(200).json(page(["original"], "old"));
        if (head === 2) return refresh.wait(request);
        return response(200).json(page(["fresh"], "new"));
      }),
      http.post("/api/v1/family/babies/{babyId}/records", ({ response }) => {
        writes();
        return response(201).json(familyRecord({ text: "合成日志", authorId: "user:mom" }));
      }),
    );
    await openFamily();
    await screen.findByRole("button", { name: "查看这张照片" });
    await reachBottom();
    await waitFor(() => expect(cursors).toEqual(["", "old"]));
    await userEvent.click(screen.getByRole("button", { name: "日志" }));
    const editor = await screen.findByRole("dialog", { name: "记录日志" });
    fireEvent.change(within(editor).getByRole("textbox", { name: "内容" }), { target: { value: "合成日志" } });
    await userEvent.click(within(editor).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(cursors).toEqual(["", "old", ""]));
    await waitFor(() => expect(tail.aborted).toBe(true));
    expect(tileIds()).toEqual(["original"]);
    expect(observing.size).toBe(0);
    await act(async () => refresh.release(HttpResponse.json(temporarilyUnavailable, { status: 503 })));
    const retry = await screen.findByRole("button", { name: retryAlbum });
    expect(tileIds()).toEqual(["original"]);
    expect(observing.size).toBe(0);
    await userEvent.click(retry);
    await waitFor(() => expect(tileIds()).toEqual(["fresh"]));
    await act(async () => tail.release(HttpResponse.json(page(["obsolete"], "old-again"))));
    await reachBottom();
    await waitFor(() => expect(tileIds()).toEqual(["fresh", "fresh-older"]));
    expect(cursors).toEqual(["", "old", "", "", "new"]);
    expect(writes).toHaveBeenCalledOnce();
  });

  it("retires a previous baby's first page and gives a different account a fresh first page", async () => {
    const firstBaby = heldResponse();
    const nextAccount = heldResponse();
    const scopes: string[] = [];
    server.use(
      http.get(albumPath, ({ params, request, response }) => {
        const id = String(params.babyId);
        scopes.push(id);
        if (id === "baby_1") return firstBaby.wait(request);
        if (scopes.length === 3) return nextAccount.wait(request);
        return response(200).json(page(["other-baby"]));
      }),
    );
    const album = mountAlbum();
    await waitFor(() => expect(scopes).toEqual(["baby_1"]));
    album.change(0, "baby_2");
    await waitFor(() => expect(tileIds()).toEqual(["other-baby"]));
    expect(firstBaby.aborted).toBe(true);
    await act(async () => firstBaby.release(HttpResponse.json(page(["old-baby"]))));
    album.change(0, "baby_2", "user:grandma");
    expect(tiles()).toHaveLength(0);
    await waitFor(() => expect(scopes).toEqual(["baby_1", "baby_2", "baby_2"]));
    await act(async () => nextAccount.release(HttpResponse.json(page(["current"]))));
    await waitFor(() => expect(tileIds()).toEqual(["current"]));
  });

  it.each([403, 404] as const)(
    "retires the gallery after a definite %s and recovers from the head only",
    async (status) => {
      const cursors: string[] = [];
      server.use(
        http.get(albumPath, ({ request, response }) => {
          const cursor = new URL(request.url).searchParams.get("cursor") ?? "";
          cursors.push(cursor);
          return cursor
            ? response(status).json(apiError(status === 403 ? "not_family_member" : "not_found"))
            : response(200).json(cursors.length === 1 ? page(["before"], "older") : page(["after"]));
        }),
      );
      mountAlbum();
      await screen.findByRole("button", { name: "查看这张照片" });
      await reachBottom();
      const retry = await screen.findByRole("button", { name: retryAlbum });
      expect(tiles()).toHaveLength(0);
      expect(observing.size).toBe(0);
      await userEvent.click(retry);
      await waitFor(() => expect(tileIds()).toEqual(["after"]));
      expect(cursors).toEqual(["", "older", ""]);
    },
  );

  it("offers a first-page reread when the album no longer accepts its previous cursor", async () => {
    const cursors: string[] = [];
    server.use(
      http.get(albumPath, ({ request, response }) => {
        const cursor = new URL(request.url).searchParams.get("cursor") ?? "";
        cursors.push(cursor);
        return cursor
          ? response(422).json(apiError("validation_failed"))
          : response(200).json(cursors.length === 1 ? page(["before"], "older") : page(["after"]));
      }),
    );
    mountAlbum();
    await screen.findByRole("button", { name: "查看这张照片" });
    await reachBottom();
    const retry = await screen.findByRole("button", { name: "重新读取云相册" });
    expect(tileIds()).toEqual(["before"]);
    await userEvent.click(retry);
    await waitFor(() => expect(tileIds()).toEqual(["after"]));
    expect(cursors).toEqual(["", "older", ""]);
  });

  it("keeps the currently viewed image across an unchanged prefix, but retires the viewer on a changed order", async () => {
    let head = 0;
    server.use(
      http.get(albumPath, ({ response }) => {
        const ids = [
          ["first", "viewed"],
          ["first", "viewed", "added"],
          ["added", "first"],
          ["first", "viewed"],
        ][head++];
        return response(200).json(page(ids));
      }),
      http.get("/api/v1/photos/assets/{assetId}", ({ params, response }) =>
        response(200).json(asset(String(params.assetId))),
      ),
    );
    const album = mountAlbum();
    await screen.findAllByRole("button", { name: "查看这张照片" });
    await userEvent.click(tiles()[0]);
    await screen.findByRole("dialog", { name: "1 / 2" });
    await userEvent.keyboard("{ArrowRight}");
    const viewer = await screen.findByRole("dialog", { name: "2 / 2" });
    album.change(1);
    await screen.findByRole("dialog", { name: "2 / 3" });
    await userEvent.click(within(viewer).getByRole("button", { name: "在相册中打开" }));
    expect(album.onShowPhoto).toHaveBeenCalledWith("viewed");
    album.change(2);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(tileIds()).toEqual(["added", "first"]);
    album.change(3);
    await waitFor(() => expect(tileIds()).toEqual(["first", "viewed"]));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
