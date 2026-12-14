import { act, render, screen, waitFor, within } from "@testing-library/react";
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
import { MemoryNotice } from "./MemoryNotice";
import { rememberMemoryTold } from "./memorySeen";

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

  it("turns to a year's memories and back, a year at a time", async () => {
    const user = userEvent.setup();
    serve();
    const thisYear = new Date().getFullYear();
    const asked: number[] = [];
    const trip: PhotoMemory = {
      ...today,
      key: "trip:2024-05-10",
      kind: "trip",
      title: "湖景三日",
      day: `${thisYear}-05-11`,
    };
    server.use(
      http.get("/api/v1/photos/memories/years/{year}", ({ params, response }) => {
        asked.push(Number(params.year));
        return response(200).json({ items: Number(params.year) === thisYear ? [trip, today] : [] });
      }),
    );
    render(<Home />);
    const row = await screen.findByRole("region", { name: "回忆" });
    await user.click(within(row).getByRole("button", { name: `回顾 ${thisYear} 年` }));
    expect(await within(row).findByRole("button", { name: "播放回忆 湖景三日" })).toBeTruthy();
    expect(within(row).getByRole("heading", { name: `${thisYear} 年的回忆` })).toBeTruthy();
    expect((within(row).getByRole("button", { name: "后一年" }) as HTMLButtonElement).disabled).toBe(true);

    await user.click(within(row).getByRole("button", { name: "前一年" }));
    expect(await within(row).findByText("这一年还没有回忆")).toBeTruthy();
    expect(asked).toEqual([thisYear, thisYear - 1]);

    await user.click(within(row).getByRole("button", { name: "回到今天" }));
    expect(within(row).getByRole("heading", { name: "回忆" })).toBeTruthy();
    expect(within(row).queryByRole("button", { name: "播放回忆 湖景三日" })).toBeNull();
  });

  it("turns the member's reminder off from the slideshow, and back on from the toast", async () => {
    const user = userEvent.setup();
    serve();
    const set: boolean[] = [];
    server.use(
      http.put("/api/v1/photos/memory-settings", async ({ request, response }) => {
        const { reminders } = await request.json();
        set.push(reminders);
        return response(200).json({ reminders });
      }),
    );
    render(<Home />);
    await user.click(await screen.findByRole("button", { name: "播放回忆 3 年前的今天" }));
    await screen.findByRole("dialog", { name: "幻灯片" });
    await user.click(within(await openMenu(user)).getByRole("menuitem", { name: "不要回忆提醒" }));
    expect(await screen.findByText("以后不再在桌面提醒回忆，可以在本地 AI 设置里重新打开")).toBeTruthy();
    expect(set).toEqual([false]);
    await user.click(screen.getByRole("button", { name: "撤销" }));
    await waitFor(() => expect(set).toEqual([false, true]));
  });
});

describe("a memory opened from the companion", () => {
  it("plays as the companion lists it", async () => {
    const asked: (string | null)[] = [];
    server.use(
      http.get("/api/v1/photos/libraries/{libraryId}/memories/{storyKey}", ({ query, response }) => {
        asked.push(query.get("surface"));
        return response(200).json({ ...today, assets: photos });
      }),
      http.post("/api/v1/photos/libraries/{libraryId}/memories/{storyKey}/actions", ({ response }) =>
        response(200).json({}),
      ),
    );
    const { unmount } = render(
      <MemoryShow
        memory={today}
        surface="companion"
        onClose={() => undefined}
        onChanged={() => undefined}
        toast={() => undefined}
      />,
    );
    await waitFor(() => expect(asked).toEqual(["companion"]));
    unmount();
    render(<MemoryShow memory={today} onClose={() => undefined} onChanged={() => undefined} toast={() => undefined} />);
    await waitFor(() => expect(asked).toEqual(["companion", null]));
  });
});

describe("the memories reminder", () => {
  beforeEach(() => localStorage.removeItem("memory-reminders-seen"));

  it("shows today's reminder on the desktop and opens the memory, once per memory and day", async () => {
    const user = userEvent.setup();
    server.use(http.get("/api/v1/photos/memories/reminder", ({ response }) => response(200).json({ memory: today })));
    const opened: PhotoMemory[] = [];
    const { unmount } = render(<MemoryNotice onOpen={(memory) => opened.push(memory)} />);
    const notice = await screen.findByRole("status", { name: "回忆提醒" });
    expect(within(notice).getByText("3 年前的今天")).toBeTruthy();
    await user.click(within(notice).getByRole("button", { name: /去看看/ }));
    expect(opened).toEqual([today]);
    expect(screen.queryByRole("status", { name: "回忆提醒" })).toBeNull();
    unmount();

    // Opened once, it does not show again on this device that day.
    render(<MemoryNotice onOpen={() => undefined} />);
    await waitFor(() => expect(screen.queryByRole("status", { name: "回忆提醒" })).toBeNull());
  });

  it("closes when the companion tells the memory it shows, and not for another", async () => {
    server.use(http.get("/api/v1/photos/memories/reminder", ({ response }) => response(200).json({ memory: today })));
    render(<MemoryNotice onOpen={() => undefined} />);
    await screen.findByRole("status", { name: "回忆提醒" });

    act(() => rememberMemoryTold({ ...today, key: "trip:2023-10-01" }));
    expect(screen.getByRole("status", { name: "回忆提醒" })).toBeTruthy();
    act(() => rememberMemoryTold(today));
    expect(screen.queryByRole("status", { name: "回忆提醒" })).toBeNull();
  });
});
