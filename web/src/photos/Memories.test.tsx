import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { setSession } from "../api/client";
import type { FamilyMemory, PhotoMemory } from "../api.generated";
import { BabyMemoryShow } from "../family/BabyMemory";
import { session } from "../test/fixtures";
import { asset, photoDetails, privateLibrary } from "../test/handlers/photos";
import { apiError, http, server } from "../test/server";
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

// A baby's 百天 and an older memory of the same family; AI 聚合 shows only
// the one on its day.
const hundredDays: FamilyMemory = {
  babyId: "baby_1",
  babyName: "小米粒",
  key: "baby:baby_1:day-100",
  day: "2026-10-08",
  today: true,
  title: "小米粒百天",
  why: "出生后的一百天",
  coverId: "photo:b",
  photos: ["photo:a", "photo:b", "photo:c"],
};
const lastMonth: FamilyMemory = { ...hundredDays, key: "baby:baby_1:month-3", today: false, title: "小米粒 3 个月了" };

// FamilyHome is AI 聚合 for a member of 家庭中心 or not.
function FamilyHome({ family }: { family: boolean }) {
  const [open, setOpen] = useState<FamilyMemory>();
  const { toast, element } = useToasts();
  const onError = (text: string) => toast({ text, tone: "error" });
  return (
    <>
      <MemoriesRow
        viewing=""
        refreshKey={0}
        family={family}
        onOpen={() => undefined}
        onOpenBaby={setOpen}
        onError={onError}
      />
      {open && <BabyMemoryShow memory={open} onClose={() => setOpen(undefined)} onError={onError} />}
      {element}
    </>
  );
}

describe("a baby's memory", () => {
  it("leads AI 聚合 on its day for the family, and plays the photos still there", async () => {
    const user = userEvent.setup();
    const older: PhotoMemory = { ...today, key: "on_this_day:10-08:2022", title: "4 年前的今天" };
    server.use(
      http.get("/api/v1/photos/memories", ({ response }) => response(200).json({ items: [older] })),
      http.post("/api/v1/photos/libraries/{libraryId}/memories/{storyKey}/actions", ({ response }) =>
        response(200).json({}),
      ),
      http.get("/api/v1/family/memories", ({ response }) => response(200).json({ items: [hundredDays, lastMonth] })),
      photoDetails(() => [asset("photo:a"), asset("photo:c")]),
      http.get("/api/v1/photos/assets/{assetId}", ({ response }) =>
        response(404).json(apiError("not_found", "asset not found")),
      ),
    );
    render(<FamilyHome family />);
    const row = await screen.findByRole("region", { name: "回忆" });
    const card = await within(row).findByRole("button", { name: "播放回忆 小米粒百天" });
    expect(within(card).getByText("出生后的一百天 · 3 张")).toBeTruthy();
    // It comes before the photos' own; the older one stays in the channel.
    await within(row).findByRole("button", { name: "播放回忆 4 年前的今天" });
    expect(within(row).getAllByRole("button", { name: /^播放回忆/ })[0]).toBe(card);
    expect(within(row).queryByRole("button", { name: "播放回忆 小米粒 3 个月了" })).toBeNull();

    await user.click(card);
    const show = await screen.findByRole("dialog", { name: "幻灯片" });
    expect(within(show).getByText("小米粒百天")).toBeTruthy();
    expect(within(show).getByRole("img").getAttribute("alt")).toBe("photo:a.jpg");
    // A photo deleted since leaves no gap: two are played.
    expect(within(show).getByText(/1 \/ 2/)).toBeTruthy();
    // Nothing of a photo memory's own menu: a baby's memory is the family's.
    expect(within(show).queryByRole("button", { name: "回忆的更多操作" })).toBeNull();
  });

  it("is not asked for outside the family", async () => {
    let asked = false;
    server.use(
      http.get("/api/v1/photos/memories", ({ response }) => response(200).json({ items: [] })),
      http.get("/api/v1/family/memories", ({ response }) => {
        asked = true;
        return response(200).json({ items: [hundredDays] });
      }),
    );
    render(<FamilyHome family={false} />);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(asked).toBe(false);
    expect(screen.queryByRole("region", { name: "回忆" })).toBeNull();
  });
});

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
