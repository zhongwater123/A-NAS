import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import { deferred } from "../test/deferred";
import { session } from "../test/fixtures";
import { musicHandlers, musicStatus } from "../test/handlers/music";
import { sizedScrollers } from "../test/layout";
import { http, server } from "../test/server";
import { MusicPanel } from "./MusicPanel";
import { track } from "./testTracks";

sizedScrollers();

it.each(["info", "menu", "menu-many"] as const)(
  "retires an old %s when its catalog track temporarily disappears",
  async (surface) => {
    const id = "user:overlay-catalog";
    localStorage.clear();
    setSession(session({ id, username: "overlay", role: "member" }, { csrfToken: "fixture" }));
    const a = track("file:transient-a", { title: "Transient track A" });
    const b = track("file:remaining-b", { title: "Remaining track B" });
    const { promise: held, resolve: release } = deferred();
    let reads = 0,
      scans = 0;
    const writes: string[] = [];
    const record = ({ request }: { request: Request }) => {
      const path = new URL(request.url).pathname;
      if (path.startsWith("/api/v1/music/") && request.method !== "GET") writes.push(`${request.method} ${path}`);
    };
    server.events.on("request:start", record);
    const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    const load = vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
    server.use(...musicHandlers({ tracks: [a, b] }));
    server.use(
      http.get("/api/v1/music/tracks", ({ response }) => {
        reads++;
        return response(200).json({ version: reads, items: reads === 2 ? [b] : [a, b] });
      }),
      http.post("/api/v1/music/library/scan", async ({ response }) => {
        if (++scans === 1) await held;
        return response(202).json(musicStatus(scans === 1 ? 1 : 2, { version: scans + 1 }));
      }),
    );
    const user = userEvent.setup();
    const row = (title: string) =>
      within(screen.getByRole("grid", { name: "歌曲" }))
        .getByText(title)
        .closest("[role=row]")!;
    const controls = () => screen.getByRole("contentinfo", { name: "播放控制" });
    try {
      render(
        <>
          <MusicPanel userId={id} />
          <button type="button">Other window</button>
        </>,
      );
      await screen.findByText(a.title);
      if (surface !== "info") {
        fireEvent.doubleClick(row(b.title));
        await waitFor(() => expect(play).toHaveBeenCalledTimes(1));
        expect(within(controls()).getByText(b.title)).toBeVisible();
      }
      if (surface === "menu-many") {
        fireEvent.click(row(a.title));
        fireEvent.click(row(b.title), { ctrlKey: true });
      }
      fireEvent.contextMenu(row(a.title));
      if (surface === "info") {
        await user.click(await screen.findByRole("menuitem", { name: "歌曲信息" }));
        expect(screen.getByRole("dialog", { name: "歌曲信息" })).toBeVisible();
        screen.getByRole("button", { name: "Other window" }).focus();
      } else {
        expect(screen.getByRole("menuitem", { name: "播放" })).toBeVisible();
        if (surface === "menu-many") expect(screen.getByText("已选 2 首歌曲")).toBeVisible();
      }
      release();
      await waitFor(() => expect(reads).toBe(2));
      await waitFor(() =>
        expect(within(screen.getByRole("grid", { name: "歌曲" })).queryByText(a.title)).not.toBeInTheDocument(),
      );
      expect(screen.queryByRole("dialog", { name: "歌曲信息" })).not.toBeInTheDocument();
      if (surface === "info") expect(screen.getByRole("button", { name: "Other window" })).toHaveFocus();
      if (surface !== "info") {
        // An invalid old menu item must not replace a still-playing valid track.
        const oldPlay = screen.queryByRole("menuitem", { name: "播放" });
        if (surface === "menu-many") expect(oldPlay).not.toBeInTheDocument();
        if (oldPlay) fireEvent.click(oldPlay);
        expect(within(controls()).getByText(b.title)).toBeVisible();
        expect(play).toHaveBeenCalledTimes(1);
      }
      const rescan = within(screen.getByRole("status", { name: "音乐库状态" })).getByRole("button", {
        name: "重新扫描音乐库",
      });
      await waitFor(() => expect(rescan).toBeEnabled());
      // Keep the other window focused while the catalogue returns. A retired
      // overlay must not reappear or reclaim focus on that later update.
      fireEvent.click(rescan);
      await waitFor(() => expect(reads).toBe(3));
      await waitFor(() => expect(within(screen.getByRole("grid", { name: "歌曲" })).getByText(a.title)).toBeVisible());
      expect(screen.queryByRole("dialog", { name: "歌曲信息" })).not.toBeInTheDocument();
      expect(screen.queryByRole("menuitem", { name: "播放" })).not.toBeInTheDocument();
      expect(scans).toBe(2);
      expect(writes).toEqual(["POST /api/v1/music/library/scan", "POST /api/v1/music/library/scan"]);
      if (surface === "info") expect(screen.getByRole("button", { name: "Other window" })).toHaveFocus();
    } finally {
      release();
      server.events.removeListener("request:start", record);
      play.mockRestore();
      pause.mockRestore();
      load.mockRestore();
    }
  },
);

it.each(["info", "menu"] as const)(
  "keeps an available %s open across a metadata-only catalog update",
  async (surface) => {
    const id = "user:overlay-catalog-preserve";
    localStorage.clear();
    setSession(session({ id, username: "overlay", role: "member" }, { csrfToken: "fixture" }));
    const a = track("file:stable-a", { title: "Old title" });
    const b = track("file:stable-b", { title: "Other title" });
    const changed = { ...a, title: "Updated title" };
    const { promise: held, resolve: release } = deferred();
    let reads = 0,
      scans = 0;
    const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    const load = vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
    server.use(...musicHandlers({ tracks: [a, b] }));
    server.use(
      http.get("/api/v1/music/tracks", ({ response }) => {
        reads++;
        return response(200).json({ version: reads, items: reads === 1 ? [a, b] : [changed, b] });
      }),
      http.post("/api/v1/music/library/scan", async ({ response }) => {
        scans++;
        await held;
        return response(202).json(musicStatus(2, { version: 2 }));
      }),
    );
    const user = userEvent.setup();
    try {
      render(<MusicPanel userId={id} />);
      const first = (await screen.findByText(a.title)).closest("[role=row]")!;
      fireEvent.contextMenu(first);
      if (surface === "info") {
        await user.click(await screen.findByRole("menuitem", { name: "歌曲信息" }));
        expect(within(screen.getByRole("dialog", { name: "歌曲信息" })).getByText(a.title)).toBeVisible();
      } else {
        expect(screen.getByRole("menuitem", { name: "播放" })).toBeVisible();
      }
      release();
      await waitFor(() => expect(reads).toBe(2));
      await waitFor(() =>
        expect(within(screen.getByRole("grid", { name: "歌曲" })).getByText(changed.title)).toBeVisible(),
      );
      if (surface === "info") {
        const dialog = screen.getByRole("dialog", { name: "歌曲信息" });
        expect(within(dialog).getByText(changed.title)).toBeVisible();
        await user.click(within(dialog).getByRole("button", { name: "完成" }));
        expect(screen.queryByRole("dialog", { name: "歌曲信息" })).not.toBeInTheDocument();
      } else {
        fireEvent.click(screen.getByRole("menuitem", { name: "播放" }));
        await waitFor(() => expect(play).toHaveBeenCalledOnce());
        expect(within(screen.getByRole("contentinfo", { name: "播放控制" })).getByText(changed.title)).toBeVisible();
      }
      expect(scans).toBe(1);
    } finally {
      release();
      play.mockRestore();
      pause.mockRestore();
      load.mockRestore();
    }
  },
);
