import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { setSession } from "../api/client";
import type { PhotoMemory } from "../api.generated";
import { session } from "../test/fixtures";
import { asset, privateLibrary } from "../test/handlers/photos";
import { http, server } from "../test/server";
import { useToasts } from "../ui/feedback";
import { MemoriesRow, MemoryShow } from "./Memories";

const alice = session({ id: "user:alice", username: "alice", role: "member" }, { csrfToken: "csrf-photo" });
const today: PhotoMemory = {
  libraryId: privateLibrary.id,
  key: "on_this_day:10-08:2023",
  kind: "on_this_day",
  day: "2026-10-08",
  title: "3 年前的今天",
  why: "2023 年 10 月 8 日",
  coverId: "photo:b",
  photos: 3,
};
const photos = [asset("photo:a"), asset("photo:b"), asset("photo:c")];

// Home is what AI 聚合 does with memories: the row, the slideshow of the one
// opened, and the toasts.
function Home() {
  const [open, setOpen] = useState<PhotoMemory>();
  const [key, setKey] = useState(0);
  const { toast, element } = useToasts();
  return (
    <>
      <MemoriesRow viewing="" refreshKey={key} onOpen={setOpen} onError={(text) => toast({ text, tone: "error" })} />
      {open && (
        <MemoryShow
          memory={open}
          onClose={() => setOpen(undefined)}
          onChanged={() => setKey((value) => value + 1)}
          toast={toast}
        />
      )}
      {element}
    </>
  );
}

// serve answers the memories as a member's decisions leave them, and keeps
// what the window asked for.
function serve() {
  const state = { hidden: false, removed: new Set<string>(), actions: [] as string[], deleted: [] as string[] };
  server.use(
    http.get("/api/v1/photos/memories", ({ response }) => response(200).json({ items: state.hidden ? [] : [today] })),
    http.get("/api/v1/photos/libraries/{libraryId}/memories/{storyKey}", ({ params, response }) =>
      response(200).json({
        ...today,
        key: params.storyKey,
        assets: photos.filter((photo) => !state.removed.has(photo.id)),
      }),
    ),
    http.post(
      "/api/v1/photos/libraries/{libraryId}/memories/{storyKey}/actions",
      async ({ params, request, response }) => {
        const body = await request.json();
        state.actions.push(body.assetId ? `${body.kind} ${body.assetId}` : body.kind);
        if (params.storyKey !== today.key) throw new Error(`the key came as ${params.storyKey}`);
        const decided = { hide: ["story", today.key], less: ["kind", "on_this_day"], remove: ["asset", body.assetId] }[
          body.kind as "hide" | "less" | "remove"
        ];
        if (body.kind === "hide") state.hidden = true;
        if (body.kind === "remove" && body.assetId) state.removed.add(body.assetId);
        return response(200).json(
          decided
            ? {
                preference: {
                  id: `pref:${body.kind}`,
                  libraryId: today.libraryId,
                  scope: decided[0] as "story" | "kind" | "asset",
                  key: decided[1] ?? "",
                  decision: body.kind === "less" ? "less" : "hidden",
                  createdAt: "2026-10-08T05:00:00Z",
                },
              }
            : {},
        );
      },
    ),
    http.post("/api/v1/photos/libraries/{libraryId}/memories/{storyKey}/album", ({ response }) =>
      response(201).json({
        id: "album:memory",
        libraryId: today.libraryId,
        name: today.title,
        createdBy: "user:alice",
        createdAt: "2026-10-08T05:00:00Z",
        photos: 3,
      }),
    ),
    http.delete("/api/v1/photos/memory-preferences/{preferenceId}", ({ params, response }) => {
      state.deleted.push(params.preferenceId);
      if (params.preferenceId === "pref:hide") state.hidden = false;
      return response(204).empty();
    }),
  );
  return state;
}

// jsdom loads no images; here every photo decodes at once.
const decode = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "decode");
beforeEach(() => {
  setSession(alice);
  Object.defineProperty(HTMLImageElement.prototype, "decode", { configurable: true, value: () => Promise.resolve() });
});
afterEach(() => {
  setSession();
  if (decode) Object.defineProperty(HTMLImageElement.prototype, "decode", decode);
  else delete (HTMLImageElement.prototype as { decode?: unknown }).decode;
});

const openMenu = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(
    within(screen.getByRole("dialog", { name: "幻灯片" })).getByRole("button", { name: "回忆的更多操作" }),
  );
  return screen.getByRole("menu");
};

describe("memories", () => {
  it("shows no row on a day without memories", async () => {
    let asked = false;
    server.use(
      http.get("/api/v1/photos/memories", ({ response }) => {
        asked = true;
        return response(200).json({ items: [] });
      }),
    );
    render(<Home />);
    await waitFor(() => expect(asked).toBe(true));
    expect(screen.queryByRole("region", { name: "回忆" })).toBeNull();
  });

  it("plays a memory under its title, and hiding it leaves the row until undone", async () => {
    const user = userEvent.setup();
    const state = serve();
    render(<Home />);
    const card = await screen.findByRole("button", { name: "播放回忆 3 年前的今天" });
    expect(within(card).getByText("2023 年 10 月 8 日 · 3 张")).toBeTruthy();
    await waitFor(() => expect(state.actions).toEqual(["shown"]));

    await user.click(card);
    const show = await screen.findByRole("dialog", { name: "幻灯片" });
    expect(within(show).getByText("3 年前的今天")).toBeTruthy();
    expect(within(show).getByRole("img").getAttribute("alt")).toBe("photo:a.jpg");
    await waitFor(() => expect(state.actions).toEqual(["shown", "open"]));

    await user.click(within(await openMenu(user)).getByRole("menuitem", { name: "隐藏这个回忆" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "幻灯片" })).toBeNull());
    await waitFor(() => expect(screen.queryByRole("region", { name: "回忆" })).toBeNull());
    expect(state.actions).toEqual(["shown", "open", "hide"]);
    expect(screen.getByText("这个回忆不会再出现")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "撤销" }));
    expect(await screen.findByRole("button", { name: "播放回忆 3 年前的今天" })).toBeTruthy();
    expect(state.deleted).toEqual(["pref:hide"]);
  });

  it("takes the photo shown out and goes on with the next; saves the memory as an album", async () => {
    const user = userEvent.setup();
    const state = serve();
    render(<Home />);
    await user.click(await screen.findByRole("button", { name: "播放回忆 3 年前的今天" }));
    await screen.findByRole("dialog", { name: "幻灯片" });

    await user.click(within(await openMenu(user)).getByRole("menuitem", { name: "把这张从回忆里去掉" }));
    await waitFor(() =>
      expect(
        within(screen.getByRole("dialog", { name: "幻灯片" }))
          .getByRole("img")
          .getAttribute("alt"),
      ).toBe("photo:b.jpg"),
    );
    expect(state.actions).toContain("remove photo:a");
    expect(screen.getByText("这张照片不会再出现在你的回忆里")).toBeTruthy();

    await user.click(within(await openMenu(user)).getByRole("menuitem", { name: "存成相册" }));
    expect(await screen.findByText("已存成相册“3 年前的今天”")).toBeTruthy();
  });
});
