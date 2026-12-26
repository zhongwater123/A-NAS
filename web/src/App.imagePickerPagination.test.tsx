import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { expect, it, vi } from "vitest";

import App from "./App";
import { bootIdentSeenKey } from "./boot/BootSplash";
import * as photoAPI from "./photos/api";
import { deferred } from "./test/deferred";
import { asset, photosHandlers, privateLibrary, sharedLibrary } from "./test/handlers/photos";
import { personalizationHandlers, settingsHandlers } from "./test/handlers/settings";
import { serveDesktop, session } from "./test/handlers/shell";
import { accountHandlers } from "./test/handlers/users";
import { sizedScrollers } from "./test/layout";
import { stubPictures } from "./test/pictures";
import { apiError, http, server } from "./test/server";

sizedScrollers();

it("keeps the currently selected gallery's photos and pagination when an older page finishes", async () => {
  localStorage.clear();
  localStorage.setItem(bootIdentSeenKey(session.user.id), "1");
  stubPictures({ hold: false });
  const account = accountHandlers(session.user);
  const wallpaper = personalizationHandlers();
  const held = deferred();
  const received = deferred();
  let oldSignal: AbortSignal | undefined;
  let moreReads = 0;
  const reads: Array<[string, string]> = [];
  let pending: ReturnType<typeof photoAPI.listTimeline> | undefined;
  const actualTimeline = photoAPI.listTimeline;
  vi.spyOn(photoAPI, "listTimeline").mockImplementation((libraryId, cursor, limit, signal) => {
    const result = actualTimeline(libraryId, cursor, limit, signal);
    if (libraryId === privateLibrary.id && cursor === "mine-next") pending = result;
    return result;
  });
  serveDesktop();
  server.use(...settingsHandlers().handlers, ...account.handlers, ...wallpaper.handlers, ...photosHandlers());
  server.use(
    http.get("/api/v1/photos/libraries/{libraryId}/timeline", async ({ params, query, request, response }) => {
      const cursor = query.get("cursor") ?? "";
      const id = params.libraryId;
      reads.push([id, cursor]);
      if (id === privateLibrary.id && cursor === "mine-next") {
        if (++moreReads === 2) {
          return response.untyped(HttpResponse.json(apiError("photos_unavailable"), { status: 503 }));
        }
        oldSignal ??= request.signal;
        await held.promise;
        received.resolve();
        return response(200).json({ items: [asset("mine-late")], next: "mine-after" });
      }
      if (id === privateLibrary.id) return response(200).json({ items: [asset("mine-first")], next: "mine-next" });
      return response(200).json({ items: [asset("shared-first", { libraryId: sharedLibrary.id })] });
    }),
  );
  const user = userEvent.setup();
  const mounted = render(<App />);
  try {
    const desktop = await screen.findByRole("region", { name: "桌面应用" });
    await user.click(within(desktop).getByRole("button", { name: "打开设置" }));
    const settings = await screen.findByRole("dialog", { name: "设置" });
    const sections = await within(settings).findByRole("navigation", { name: "设置分区" });
    await user.click(within(sections).getByRole("button", { name: "我的账号" }));
    await user.click(await within(settings).findByRole("button", { name: "更换头像" }));
    const picker = within(settings).getByRole("dialog", { name: "更换头像" });
    await user.click(within(picker).getByRole("tab", { name: "相册" }));
    await within(picker).findByRole("button", { name: "选择 mine-first.jpg" });
    await user.click(within(picker).getByRole("button", { name: "加载更多照片" }));
    await waitFor(() => expect(reads).toContainEqual([privateLibrary.id, "mine-next"]));
    await user.click(within(picker).getByRole("button", { name: "共享图库" }));
    const shared = await within(picker).findByRole("button", { name: "选择 shared-first.jpg" });
    expect(shared).toBeInTheDocument();
    expect(within(picker).getByRole("button", { name: "共享图库" })).toHaveAttribute("aria-pressed", "true");
    await act(async () => {
      held.resolve();
      await received.promise;
      await pending?.catch(() => undefined);
    });
    expect.soft(shared).toBeInTheDocument();
    expect.soft(within(picker).queryByRole("button", { name: "选择 mine-first.jpg" })).toBeNull();
    expect.soft(within(picker).queryByRole("button", { name: "选择 mine-late.jpg" })).toBeNull();
    expect.soft(within(picker).queryByRole("button", { name: "加载更多照片" })).toBeNull();
    expect(oldSignal?.aborted).toBe(true);
    expect(reads).toEqual([
      [privateLibrary.id, ""],
      [privateLibrary.id, "mine-next"],
      [sharedLibrary.id, ""],
    ]);

    // A fresh visit still supports ordinary pagination and selection.
    await user.click(within(picker).getByRole("button", { name: "我的图库" }));
    await within(picker).findByRole("button", { name: "选择 mine-first.jpg" });
    await user.click(within(picker).getByRole("button", { name: "加载更多照片" }));
    expect(await within(picker).findByRole("alert")).toBeVisible();
    expect(within(picker).getByRole("button", { name: "选择 mine-first.jpg" })).toBeEnabled();
    const retry = within(picker).getByRole("button", { name: "加载更多照片" });
    expect(retry).toBeEnabled();
    expect(moreReads).toBe(2);
    await user.click(retry);
    expect(await within(picker).findByRole("button", { name: "选择 mine-late.jpg" })).toBeEnabled();
    expect(within(picker).getByRole("button", { name: "选择 mine-first.jpg" })).toBeEnabled();
    expect(reads).toEqual([
      [privateLibrary.id, ""],
      [privateLibrary.id, "mine-next"],
      [sharedLibrary.id, ""],
      [privateLibrary.id, ""],
      [privateLibrary.id, "mine-next"],
      [privateLibrary.id, "mine-next"],
    ]);
    expect(account.sent.avatars).toHaveLength(0);
    expect(wallpaper.sent.images).toHaveLength(0);
  } finally {
    held.resolve();
    mounted.unmount();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  }
});
