import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import { session } from "../test/fixtures";
import { musicHandlers } from "../test/handlers/music";
import { sizedScrollers } from "../test/layout";
import { server } from "../test/server";
import { MusicPanel } from "./MusicPanel";
import { track } from "./testTracks";

sizedScrollers();

it.each(["songs", "genre"])("plays the displayed artist order from %s", async (view) => {
  const userId = "user:artist-sort";
  const key = `a-nas.music.${userId}.player`;
  localStorage.clear();
  setSession(session({ id: userId, username: "sort", role: "member" }, { csrfToken: "csrf" }));
  const genre = ["独立音乐"];
  const tracks = [
    track("file:late", { title: "A title", artists: ["Mira", "Leo"], album: "夜", genres: genre }),
    track("file:second", { title: "B title", artist: "Mira", artists: [], album: "夜", trackNo: 2, genres: genre }),
    track("file:other", { title: "C title", artists: ["Zed"], album: "夜" }),
    track("file:first", { title: "D title", artists: ["Mira"], album: "夜", trackNo: 1, genres: genre }),
  ];
  server.use(...musicHandlers({ tracks }));
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => undefined);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  const mounted = render(<MusicPanel userId={userId} />);
  try {
    const sort = await screen.findByRole("combobox", { name: "排序方式" });
    expect(sort).toHaveValue("title:asc");
    if (view === "songs") {
      fireEvent.change(sort, { target: { value: "artist:asc" } });
      expect(sort).toHaveValue("artist:asc");
    } else {
      fireEvent.click(screen.getByRole("button", { name: /^类型/ }));
      fireEvent.click(await screen.findByRole("button", { name: /独立音乐/ }));
    }
    const ordered = [tracks[3], tracks[1], tracks[0], ...(view === "songs" ? [tracks[2]] : [])];
    const rows = within(screen.getByRole("grid", { name: "歌曲" }))
      .getAllByRole("row")
      .slice(1);
    expect(rows).toHaveLength(ordered.length);
    rows.forEach((row, i) => expect(within(row).getByText(ordered[i].title)).toBeVisible());
    fireEvent.click(screen.getByRole("button", { name: "播放全部" }));
    await waitFor(() =>
      expect(JSON.parse(localStorage.getItem(key) ?? "null")).toMatchObject({
        queue: ordered.map((item) => item.id),
        index: 0,
      }),
    );
  } finally {
    mounted.unmount();
    vi.restoreAllMocks();
  }
});
