import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse } from "msw";
import { expect, it } from "vitest";

import { setSession } from "../api/client";
import { deferred } from "../test/deferred";
import { session } from "../test/fixtures";
import { musicHandlers } from "../test/handlers/music";
import { sizedScrollers } from "../test/layout";
import { http, server } from "../test/server";
import { MusicPanel } from "./MusicPanel";
import { track } from "./testTracks";

sizedScrollers();

it("does not describe a held favorite check as current when another favorite becomes uncertain", async () => {
  const id = "user:favorite-check-owner";
  localStorage.clear();
  setSession(session({ id, username: "fixture", role: "member" }, { csrfToken: "fixture" }));
  const a = track("file:favorite-a", { title: "Favorite A" });
  const b = track("file:favorite-b", { title: "Favorite B" });
  const bReceipt = deferred();
  const firstRead = deferred();
  const entries = new Set<string>();
  const writes: string[] = [];
  let reads = 0;
  server.use(...musicHandlers({ tracks: [a, b] }));
  server.use(
    http.get("/api/v1/music/favorites", async ({ response }) => {
      const snapshot = [...entries];
      if (++reads === 2) await firstRead.promise;
      return response(200).json({
        items: snapshot.map((trackId) => ({ trackId, addedAt: "2026-10-01T00:00:00Z" })),
      });
    }),
    http.put("/api/v1/music/favorites/{trackId}", async ({ params, response }) => {
      writes.push(params.trackId);
      if (params.trackId === b.id) await bReceipt.promise;
      entries.add(params.trackId);
      return response.untyped(new HttpResponse(null, { status: 503 }));
    }),
  );
  const mounted = render(<MusicPanel userId={id} />);
  const row = (title: string) =>
    within(screen.getByRole("grid", { name: "歌曲" }))
      .getByText(title)
      .closest<HTMLElement>("[role=row]")!;
  const button = (title: string, name: "收藏" | "取消收藏") => within(row(title)).getByRole("button", { name });
  try {
    await screen.findByText(a.title);
    await waitFor(() => expect(button(a.title, "收藏")).toBeEnabled());
    expect(reads).toBe(1);
    fireEvent.click(button(a.title, "收藏"));
    fireEvent.click(button(b.title, "收藏"));
    await waitFor(() => expect([...writes].sort()).toEqual([a.id, b.id]));
    await waitFor(() => expect(button(a.title, "收藏")).toBeDisabled());
    expect(button(b.title, "取消收藏")).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "查看收藏状态" }));
    await waitFor(() => expect(reads).toBe(2));
    expect(screen.getByRole("button", { name: "正在读取收藏状态…" })).toBeDisabled();
    // B's receipt becomes unknown after A's read captured a snapshot.
    bReceipt.resolve();
    await waitFor(() => expect(button(b.title, "收藏")).toBeDisabled());
    firstRead.resolve();
    await waitFor(() => expect(button(a.title, "取消收藏")).toBeDisabled());
    expect(button(b.title, "收藏")).toBeDisabled();
    expect(screen.getByRole("button", { name: "查看收藏状态" })).toBeEnabled();
    expect(reads).toBe(2);
    expect([...writes].sort()).toEqual([a.id, b.id]);
    expect(screen.queryByText("已读取当前收藏状态，未确认的歌曲在本窗口仍不能修改。")).not.toBeInTheDocument();
    // A's bit can be shown, but B has never had a membership read after its
    // unknown receipt; only another explicit GET may observe its current bit.
    expect(screen.getByText(/收藏修改未确认，在本窗口不能再修改这些歌曲的收藏/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "查看收藏状态" }));
    await waitFor(() => expect(button(b.title, "取消收藏")).toBeDisabled());
    expect(button(a.title, "取消收藏")).toBeDisabled();
    expect(await screen.findByText("已读取当前收藏状态，未确认的歌曲在本窗口仍不能修改。")).toBeVisible();
    expect(reads).toBe(3);
    expect([...writes].sort()).toEqual([a.id, b.id]);
  } finally {
    bReceipt.resolve();
    firstRead.resolve();
    mounted.unmount();
    setSession();
  }
});
