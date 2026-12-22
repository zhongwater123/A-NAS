import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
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

const tracks = Array.from({ length: 48 }, (_, i) =>
  track(`file:fav-${String(i).padStart(2, "0")}`, {
    title: `Favorite Song ${String(i).padStart(2, "0")}`,
    durationMs: 200_000,
  }),
);
async function bulk(on = true) {
  const user = userEvent.setup();
  const grid = await screen.findByRole("grid", { name: "歌曲" });
  grid.focus();
  await user.keyboard("{Control>}a{/Control}");
  await user.keyboard("{Shift>}{F10}{/Shift}");
  const menu = await screen.findByRole("menu", { name: "歌曲菜单" });
  expect(within(menu).getByText("已选 48 首歌曲")).toBeVisible();
  await user.click(within(menu).getByRole("menuitem", { name: on ? "收藏这 48 首" : "取消收藏" }));
}
const ids = (i: number) => tracks[i].id;
const favrow = (i: number) => within(screen.getByRole("row", { name: new RegExp(tracks[i].title) }));

it("holds bulk admission to a small per-window bound", async () => {
  const id = "user:bulkBound";
  localStorage.clear();
  setSession(session({ id, username: "fixture", role: "member" }, { csrfToken: "fixture" }));
  const gate = deferred();
  let active = 0,
    peak = 0;
  const sent: string[] = [];
  server.use(...musicHandlers({ tracks }));
  server.use(
    http.put("/api/v1/music/favorites/{trackId}", async ({ params }) => {
      sent.push(params.trackId);
      active++;
      peak = Math.max(peak, active);
      await gate.promise;
      active--;
      return new HttpResponse(null, { status: 204 });
    }),
  );
  const mounted = render(<MusicPanel userId={id} />);
  try {
    await bulk();
    await waitFor(() => expect(sent).toHaveLength(8));
    // Drain all JS/MSW admission work while the endpoints remain held.
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 80));
    });
    expect(peak).toBe(8);
    expect(sent).toHaveLength(8);
    expect(screen.getByText("正在保存收藏，关闭窗口会停止尚未发送的修改。")).toBeVisible();
    expect(favrow(12).getByRole("button", { name: "取消收藏" })).toBeInTheDocument();
    // Reverse and re-add the whole selection repeatedly while all slots are
    // held. Cancelled queue tokens must not become extra requests after a
    // new gesture for the same track, even when the FIFO is compacted.
    for (let cycle = 0; cycle < 5; cycle++) {
      await bulk(false);
      expect(favrow(12).getByRole("button", { name: "收藏" })).toBeInTheDocument();
      await bulk();
      expect(favrow(12).getByRole("button", { name: "取消收藏" })).toBeInTheDocument();
    }
    expect(sent).toHaveLength(8);
    gate.resolve();
    await waitFor(() => expect(sent).toHaveLength(48), { timeout: 5000 });
    expect(new Set(sent).size).toBe(48);
    expect(peak).toBeLessThanOrEqual(8);
    await waitFor(() => expect(screen.queryByText("正在保存收藏，关闭窗口会停止尚未发送的修改。")).toBeNull());
  } finally {
    mounted.unmount();
    gate.resolve();
  }
});

it("coalesces queued reversals, orders admitted reversals and fences only unknown tracks", async () => {
  const id = "user:bulkSemantics";
  localStorage.clear();
  setSession(session({ id, username: "fixture", role: "member" }, { csrfToken: "fixture" }));
  const all = deferred();
  let active = 0,
    peak = 0,
    reads = 0;
  const events: Array<{ id: string; method: string; gate: ReturnType<typeof deferred<void>>; unknown: boolean }> = [];
  const entries = new Set<string>();
  const receive = async (id: string, method: string) => {
    const event = { id, method, gate: deferred(), unknown: false };
    events.push(event);
    active++;
    peak = Math.max(peak, active);
    await Promise.race([event.gate.promise, all.promise]);
    active--;
    if (event.unknown) return new HttpResponse(null, { status: 503 });
    if (method === "PUT") entries.add(id);
    else entries.delete(id);
    return new HttpResponse(null, { status: 204 });
  };
  server.use(...musicHandlers({ tracks }));
  server.use(
    http.get("/api/v1/music/favorites", ({ response }) => {
      reads++;
      return response(200).json({
        items: [...entries].map((trackId) => ({ trackId, addedAt: "2026-10-01T00:00:00Z" })),
      });
    }),
    http.put("/api/v1/music/favorites/{trackId}", async ({ params, response }) =>
      response.untyped(await receive(params.trackId, "PUT")),
    ),
    http.delete("/api/v1/music/favorites/{trackId}", async ({ params, response }) =>
      response.untyped(await receive(params.trackId, "DELETE")),
    ),
  );
  const mounted = render(<MusicPanel userId={id} />);
  try {
    await bulk();
    await waitFor(() => expect(events).toHaveLength(8));
    // The order in which requests arrive at the mock can differ from the
    // order of admission; identify the held requests by track, not arrival.
    const first = events.find((event) => event.id === ids(0))!;
    const second = events.find((event) => event.id === ids(1))!;
    expect(first).toMatchObject({ id: ids(0), method: "PUT" });
    expect(second).toMatchObject({ id: ids(1), method: "PUT" });
    // Reverse A while its PUT is admitted, two later tracks while unsent.
    fireEvent.click(favrow(0).getByRole("button", { name: "取消收藏" }));
    fireEvent.click(favrow(12).getByRole("button", { name: "取消收藏" }));
    fireEvent.click(favrow(13).getByRole("button", { name: "取消收藏" }));
    fireEvent.click(favrow(13).getByRole("button", { name: "收藏" }));
    expect(events.some((event) => event.method === "DELETE")).toBe(false);
    expect(events.some((event) => event.id === ids(12) || event.id === ids(13))).toBe(false);
    // A remains pending. B fails ambiguously; unrelated queued work progresses.
    second.unknown = true;
    second.gate.resolve();
    await waitFor(() => expect(favrow(1).getByRole("button", { name: "收藏" })).toBeDisabled());
    await waitFor(() => expect(events.some((event) => event.id === ids(8))).toBe(true));
    expect(events.filter((event) => event.id === ids(0))).toHaveLength(1);
    expect(screen.getByRole("button", { name: "查看收藏状态" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "查看收藏状态" }));
    await waitFor(() => expect(reads).toBe(2));
    expect(await screen.findByText("已读取当前收藏状态，未确认的歌曲在本窗口仍不能修改。")).toBeVisible();
    expect(favrow(1).getByRole("button", { name: "收藏" })).toBeDisabled();
    first.gate.resolve();
    // Let every accepted/queued request settle. Follow-up order cannot overwrite last intent.
    all.resolve();
    await waitFor(() => expect(events.length).toBe(48), { timeout: 5000 });
    await waitFor(() => expect(active).toBe(0));
    const forTrack = (i: number) => events.filter((event) => event.id === ids(i)).map((event) => event.method);
    expect(forTrack(0)).toEqual(["PUT", "DELETE"]);
    expect(forTrack(1)).toEqual(["PUT"]);
    expect(forTrack(12)).toEqual([]);
    expect(forTrack(13)).toEqual(["PUT"]);
    expect(peak).toBeLessThanOrEqual(8);
    expect(favrow(0).getByRole("button", { name: "收藏" })).toBeEnabled();
    expect(favrow(12).getByRole("button", { name: "收藏" })).toBeEnabled();
    expect(favrow(13).getByRole("button", { name: "取消收藏" })).toBeEnabled();
    expect(favrow(1).getByRole("button", { name: "收藏" })).toBeDisabled();
    expect(entries.size).toBe(45);
  } finally {
    mounted.unmount();
    all.resolve();
  }
});

it.each(["close", "switch account"])("retires queued unsent favorites on %s", async (mode) => {
  const id = "user:bulkOld";
  localStorage.clear();
  setSession(session({ id, username: "old", role: "member" }, { csrfToken: "oldfixture" }));
  const gate = deferred();
  const admitted: Array<{ id: string; signal: AbortSignal }> = [];
  server.use(...musicHandlers({ tracks }));
  server.use(
    http.put("/api/v1/music/favorites/{trackId}", async ({ request, params }) => {
      admitted.push({ id: params.trackId, signal: request.signal });
      await gate.promise;
      return new HttpResponse(null, { status: 204 });
    }),
  );
  const old = render(<MusicPanel userId={id} />);
  try {
    await bulk();
    await waitFor(() => expect(admitted).toHaveLength(8));
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 50));
    });
    const count = admitted.length;
    expect(count).toBeLessThanOrEqual(8);
    if (mode === "switch account") {
      const nextId = "user:bulkNew";
      setSession(session({ id: nextId, username: "new", role: "member" }, { csrfToken: "newfixture" }));
      old.rerender(<MusicPanel userId={nextId} />);
      expect(
        await within(await screen.findByRole("row", { name: /Favorite Song 00/ })).findByRole("button", {
          name: "收藏",
        }),
      ).toBeEnabled();
    } else old.unmount();
    expect(admitted.every((event) => event.signal.aborted)).toBe(true);
    await act(async () => {
      gate.resolve();
      await new Promise((resolve) => window.setTimeout(resolve, 50));
    });
    expect(admitted).toHaveLength(count);
    if (mode === "switch account") expect(favrow(0).getByRole("button", { name: "收藏" })).toBeEnabled();
  } finally {
    gate.resolve();
  }
});
