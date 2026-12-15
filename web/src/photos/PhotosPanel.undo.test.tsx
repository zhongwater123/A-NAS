import { act, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import { deferred } from "../test/deferred";
import { session } from "../test/fixtures";
import { album, asset, photosHandlers, privateLibrary } from "../test/handlers/photos";
import { sizedScrollers } from "../test/layout";
import { apiError, http, server } from "../test/server";
import { runEach } from "./model";
import { PhotosPanel } from "./PhotosPanel";
import { useSelection } from "./selection";
import * as uploadHooks from "./usePlaceUploads";

const alice = session({ id: "user:alice", username: "alice", role: "member" }, { csrfToken: "csrf-photo" });
const first = album("album:first", "甲组");
const second = album("album:second", "乙组");
const a = "photo:a";
const b = "photo:b";
const candidates = [a, b];

sizedScrollers();
beforeEach(() => setSession(alice));
afterEach(() => {
  setSession();
  window.localStorage.clear();
});

type Group = "album" | "tag";
type UndoError =
  | "unavailable"
  | "lost"
  | "details"
  | "accepted"
  | "empty"
  | "incomplete"
  | "invalid"
  | "invalid-date"
  | "date-only"
  | "no-such-day"
  | "wrong-time"
  | "null"
  | "wrong-asset"
  | "trashed"
  | "missing-group"
  | "wrong-library";
interface Outcome {
  name: string;
  removeFails?: string[];
  undoErrors?: Partial<Record<string, UndoError>>;
}

const outcomes: Outcome[] = [
  { name: "one undo receives a 503", undoErrors: { [b]: "unavailable" } },
  { name: "both undos receive a 503", undoErrors: { [a]: "unavailable", [b]: "unavailable" } },
  { name: "all undo requests succeed" },
  { name: "one initial removal fails and its only undo fails", removeFails: [b], undoErrors: { [a]: "unavailable" } },
  { name: "one initial removal fails and only the confirmed removal is undone", removeFails: [b] },
  { name: "a committed write loses its response", undoErrors: { [b]: "lost" } },
  { name: "a committed write cannot return its details", undoErrors: { [b]: "details" } },
  { name: "an accepted reply is not a confirmed undo", undoErrors: { [b]: "accepted" } },
  { name: "an empty 204 reply does not confirm the undo", undoErrors: { [b]: "empty" } },
  { name: "a 200 reply with only the photo identity does not confirm the undo", undoErrors: { [b]: "incomplete" } },
  { name: "a 200 reply with an invalid photo field does not confirm the undo", undoErrors: { [b]: "invalid" } },
  { name: "a clearly invalid import time does not confirm the undo", undoErrors: { [b]: "invalid-date" } },
  { name: "an import date without its time does not confirm the undo", undoErrors: { [b]: "date-only" } },
  { name: "an import time on no calendar day does not confirm the undo", undoErrors: { [b]: "no-such-day" } },
  { name: "another import time does not confirm the undo", undoErrors: { [b]: "wrong-time" } },
  { name: "a trashed photo does not confirm the undo", undoErrors: { [b]: "trashed" } },
  { name: "a photo no longer in this group does not confirm the undo", undoErrors: { [b]: "missing-group" } },
  { name: "a 200 null reply does not confirm the undo", undoErrors: { [b]: "null" } },
  { name: "a 200 complete reply for another photo does not confirm the undo", undoErrors: { [b]: "wrong-asset" } },
  { name: "a 200 complete reply for another library does not confirm the undo", undoErrors: { [b]: "wrong-library" } },
  {
    name: "no photo becomes visible when both successful-looking replies are unconfirmed",
    undoErrors: { [a]: "incomplete", [b]: "wrong-asset" },
  },
];

function serveGroup(
  group: Group,
  options: {
    initial?: string[];
    removeFails?: string[];
    undoErrors?: Partial<Record<string, UndoError>>;
    holdUndoResponse?: () => Promise<void>;
    holdRemoveResponse?: () => Promise<void>;
  } = {},
) {
  const groups = new Map([first, second].map((item) => [item.name, new Set(candidates)]));
  if (options.initial) groups.set(first.name, new Set(options.initial));
  const removed: [string, string][] = [];
  const undone: [string, string][] = [];
  const reads: string[] = [];
  const list = (name: string) => {
    reads.push(name);
    return [...(groups.get(name) ?? [])].map((id) => asset(id));
  };
  const remove = (name: string, id: string) => {
    removed.push([name, id]);
    if (options.removeFails?.includes(id)) return false;
    groups.get(name)?.delete(id);
    return true;
  };
  const restore = async (name: string, id: string) => {
    undone.push([name, id]);
    const error = options.undoErrors?.[id];
    if (error !== "unavailable") groups.get(name)?.add(id);
    // The write and the response are separate; releasing the reply must not
    // perform another write after a subsequent removal.
    await options.holdUndoResponse?.();
    if (error === "lost") return HttpResponse.error();
    if (error === "details") return HttpResponse.json(apiError("request_failed"), { status: 500 });
    if (error === "unavailable") return HttpResponse.json(apiError("photos_unavailable"), { status: 503 });
    if (error === "accepted") return HttpResponse.json(asset(id), { status: 202 });
    if (error === "empty") return new HttpResponse(null, { status: 204 });
    if (error === "incomplete") return HttpResponse.json({ id, libraryId: privateLibrary.id });
    if (error === "invalid") return HttpResponse.json({ ...asset(id), width: "4000" });
    if (error === "invalid-date") return HttpResponse.json(asset(id, { importedAt: "not a date" }));
    if (error === "date-only") return HttpResponse.json(asset(id, { importedAt: "2026-10-08" }));
    if (error === "no-such-day") return HttpResponse.json(asset(id, { importedAt: "2026-02-30T09:00:00Z" }));
    if (error === "wrong-time") return HttpResponse.json(asset(id, { importedAt: "2026-10-08T09:00:01Z" }));
    if (error === "trashed")
      return HttpResponse.json(
        asset(id, {
          albums: [{ id: first.id, name: first.name }],
          tags: [first.name],
          trash: { trashedAt: "2026-12-01T00:00:00Z", trashedBy: "user:alice", purgeAfter: "2026-12-16T00:00:00Z" },
        }),
      );
    if (error === "missing-group")
      return HttpResponse.json(asset(id, { albums: [{ id: second.id, name: second.name }], tags: [second.name] }));
    if (error === "null") return HttpResponse.json(null);
    if (error === "wrong-asset") return HttpResponse.json(asset("photo:another"));
    if (error === "wrong-library") return HttpResponse.json(asset(id, { libraryId: "library:another" }));
    return null;
  };
  const nameOfAlbum = (id: string) => [first, second].find((item) => item.id === id)?.name ?? id;
  server.use(
    ...photosHandlers({
      albums: {
        [privateLibrary.id]: () =>
          [first, second].map((item) => ({ ...item, photos: groups.get(item.name)?.size ?? 0 })),
      },
      tags: () =>
        [...groups].flatMap(([name, ids]) => {
          const coverId = ids.values().next().value;
          return coverId ? [{ name, photos: ids.size, coverId }] : [];
        }),
    }),
  );
  if (group === "album") {
    server.use(
      http.get("/api/v1/photos/albums/{albumId}/assets", ({ params, response }) =>
        response(200).json({ items: list(nameOfAlbum(params.albumId)) }),
      ),
      http.delete("/api/v1/photos/albums/{albumId}/assets/{assetId}", async ({ params, response }) => {
        if (!remove(nameOfAlbum(params.albumId), params.assetId)) return response(403).json(apiError("forbidden"));
        await options.holdRemoveResponse?.();
        return response(204).empty();
      }),
      http.post("/api/v1/photos/albums/{albumId}/assets", async ({ params, request, response }) => {
        const { assetId } = await request.json();
        const error = await restore(nameOfAlbum(params.albumId), assetId);
        return error
          ? response.untyped(error)
          : response(200).json(asset(assetId, { albums: [{ id: params.albumId, name: nameOfAlbum(params.albumId) }] }));
      }),
    );
  } else {
    server.use(
      http.get("/api/v1/photos/tags/{name}/assets", ({ params, response }) =>
        response(200).json({ items: list(params.name) }),
      ),
      http.delete("/api/v1/photos/assets/{assetId}/tags/{name}", async ({ params, response }) => {
        if (!remove(params.name, params.assetId)) return response(403).json(apiError("forbidden"));
        await options.holdRemoveResponse?.();
        return response(200).json(asset(params.assetId));
      }),
      http.post("/api/v1/photos/assets/{assetId}/tags", async ({ params, request, response }) => {
        const { name } = await request.json();
        const error = await restore(name, params.assetId);
        return error ? response.untyped(error) : response(200).json(asset(params.assetId, { tags: [name] }));
      }),
    );
  }
  return { groups, removed, undone, reads };
}

const userOf = () => userEvent.setup();
type User = ReturnType<typeof userOf>;

async function openGroup(user: User, group: Group, name: string) {
  await user.click(await screen.findByRole("button", { name: `打开${group === "album" ? "相册" : "标签"} ${name}` }));
  expect(await screen.findByRole("heading", { name })).toBeTruthy();
}

async function openGroups(user: User, group: Group) {
  render(<PhotosPanel userId="user:alice" userName="alice" isAdmin={false} />);
  await user.click(await screen.findByRole("button", { name: group === "album" ? /^相册/ : "AI 聚合" }));
  await openGroup(user, group, first.name);
}

async function removeSelected(user: User, group: Group, ids: string[]) {
  for (const id of ids) await user.click(await screen.findByRole("checkbox", { name: `选择 ${id}.jpg` }));
  await user.click(screen.getByRole("button", { name: group === "album" ? "移出相册" : "去掉标签" }));
}

const shownPhotos = () => candidates.filter((id) => screen.queryByRole("button", { name: `查看 ${id}.jpg` }));

it("stops a photo batch before dispatching another write in a new session", async () => {
  const held = deferred();
  const write = vi.fn(() => held.promise);
  const batch = runEach([1, 2, 3, 4], write);
  expect(write).toHaveBeenCalledTimes(3);
  setSession();
  setSession(session({ id: "user:bob", username: "bob", role: "member" }, { csrfToken: "csrf-bob" }));
  held.resolve();
  await batch;
  expect(write).toHaveBeenCalledTimes(3);
});

describe.each(["album", "tag"] as const)("PhotosPanel %s undo receipts", (group) => {
  it("reloads a confirmed photo if an upload refreshed the grid while it was removed", async () => {
    const uploads = vi.spyOn(uploadHooks, "usePlaceUploads");
    try {
      const fixture = serveGroup(group);
      const user = userOf();
      await openGroups(user, group);
      await removeSelected(user, group, [a]);
      const undo = await screen.findByRole("button", { name: "撤销" });
      act(() => uploads.mock.lastCall![0].setRefreshKey((value) => value + 1));
      await waitFor(() => expect(fixture.reads).toHaveLength(2));
      await user.click(undo);
      await screen.findByText(/已撤销 1 张/);
      await waitFor(() => expect(shownPhotos()).toContain(a));
      expect(fixture.undone).toEqual([[first.name, a]]);
    } finally {
      uploads.mockRestore();
    }
  });

  it("keeps the newer group and its selection when an earlier removal is confirmed", async () => {
    let release!: () => void;
    const delayed = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fixture = serveGroup(group, { holdRemoveResponse: () => delayed });
    const user = userOf();
    await openGroups(user, group);

    try {
      await removeSelected(user, group, [a]);
      await waitFor(() => expect(fixture.removed).toEqual([[first.name, a]]));
      await user.click(screen.getByRole("button", { name: "取消选择" }));
      await user.click(screen.getByRole("button", { name: "返回" }));
      await openGroup(user, group, second.name);
      await user.click(await screen.findByRole("checkbox", { name: `选择 ${b}.jpg` }));

      expect(shownPhotos()).toEqual(candidates);
      expect(screen.getByRole("checkbox", { name: `选择 ${b}.jpg`, checked: true })).toBeTruthy();
      await act(async () => release());
      expect(await screen.findByRole("button", { name: "撤销" })).toBeTruthy();
      expect(shownPhotos()).toEqual(candidates);
      expect(screen.getByRole("checkbox", { name: `选择 ${b}.jpg`, checked: true })).toBeTruthy();
      expect([...fixture.groups.get(first.name)!]).toEqual([b]);
      expect([...fixture.groups.get(second.name)!]).toEqual(candidates);
      expect(fixture.removed).toEqual([[first.name, a]]);
      expect(fixture.undone).toEqual([]);
    } finally {
      release();
    }
  });

  it("preserves a photo selected while another photo's removal is pending in the same group", async () => {
    let release!: () => void;
    const delayed = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fixture = serveGroup(group, { holdRemoveResponse: () => delayed });
    const user = userOf();
    await openGroups(user, group);
    try {
      await removeSelected(user, group, [a]);
      await waitFor(() => expect(fixture.removed).toEqual([[first.name, a]]));
      await user.click(await screen.findByRole("checkbox", { name: `选择 ${b}.jpg` }));
      expect(screen.getByText("已选 2 张")).toBeTruthy();

      await act(async () => release());
      expect(await screen.findByRole("button", { name: "撤销" })).toBeTruthy();
      expect(shownPhotos()).toEqual([b]);
      expect(screen.getByRole("checkbox", { name: `选择 ${b}.jpg`, checked: true })).toBeTruthy();
      expect(screen.getByText("已选 1 张")).toBeTruthy();
      expect([...fixture.groups.get(first.name)!]).toEqual([b]);
      expect(fixture.removed).toEqual([[first.name, a]]);
      expect(fixture.undone).toEqual([]);
    } finally {
      release();
    }
  });

  it.each(outcomes)("$name", async ({ removeFails, undoErrors }) => {
    const fixture = serveGroup(group, { removeFails, undoErrors });
    const user = userOf();
    await openGroups(user, group);
    await removeSelected(user, group, candidates);

    const undo = await screen.findByRole("button", { name: "撤销" });
    const notRemoved = candidates.filter((id) => removeFails?.includes(id));
    const eligible = candidates.filter((id) => !notRemoved.includes(id));
    const confirmed = eligible.filter((id) => !undoErrors?.[id]);
    const unknown = eligible.filter((id) => undoErrors?.[id]);
    const expected = candidates.filter((id) => confirmed.includes(id) || notRemoved.includes(id));
    expect(shownPhotos()).toEqual(notRemoved);
    expect(fixture.removed.toSorted()).toEqual(candidates.map((id) => [first.name, id]));
    await user.click(undo);

    if (unknown.length) {
      // Old code has no outcome toast and instead publishes the unconfirmed
      // tile. Wait for either signal, and then check what the grid claims.
      await waitFor(() =>
        expect(Boolean(screen.queryByText(/未确认撤销/) || shownPhotos().some((id) => unknown.includes(id)))).toBe(
          true,
        ),
      );
      expect(shownPhotos()).toEqual(expected);
      const receipt = screen.getByText(new RegExp(`${unknown.length} 张未确认撤销`));
      expect(receipt).toHaveTextContent(`重新打开${group === "album" ? "相册" : "标签"}核对`);
      if (confirmed.length) expect(receipt).toHaveTextContent(`已撤销 ${confirmed.length} 张`);
      else expect(receipt).not.toHaveTextContent("已撤销");
      await user.click(within(receipt.parentElement!).getByRole("button", { name: "原因" }));
      for (const id of unknown) {
        expect(within(receipt.parentElement!).getByText(new RegExp(`${id}\\.jpg`))).toBeTruthy();
      }
    } else {
      await waitFor(() => expect(shownPhotos()).toEqual(expected));
    }
    expect(fixture.undone.toSorted()).toEqual(eligible.map((id) => [first.name, id]));
    const writtenDespiteUnknown = unknown.filter((id) => undoErrors?.[id] !== "unavailable");
    const actual = candidates.filter((id) => expected.includes(id) || writtenDespiteUnknown.includes(id));
    expect([...fixture.groups.get(first.name)!].toSorted()).toEqual(actual);
    expect(fixture.reads).toEqual([first.name]);
    if (actual.length !== expected.length) {
      // Taking the suggested read-only next step can reveal a committed write
      // without the window replaying any request.
      await user.click(screen.getByRole("button", { name: "返回" }));
      await openGroup(user, group, first.name);
      await waitFor(() => expect(shownPhotos()).toEqual(actual));
      expect(fixture.reads).toEqual([first.name, first.name]);
      expect(fixture.undone.toSorted()).toEqual(eligible.map((id) => [first.name, id]));
    }
  });

  it("does not offer undo if no original removal was confirmed", async () => {
    const fixture = serveGroup(group, { removeFails: candidates });
    const user = userOf();
    await openGroups(user, group);
    await removeSelected(user, group, candidates);
    expect(await screen.findByText(/2 张未成功/)).toBeTruthy();
    expect(shownPhotos()).toEqual(candidates);
    expect(screen.queryByRole("button", { name: "撤销" })).toBeNull();
    expect(fixture.undone).toEqual([]);
  });

  it("does not apply a late receipt from the first group to the second group's grid or selection", async () => {
    let release = () => {};
    const delayed = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fixture = serveGroup(group, { initial: [a], holdUndoResponse: () => delayed });
    const user = userOf();
    await openGroups(user, group);
    await removeSelected(user, group, [a]);
    await user.click(await screen.findByRole("button", { name: "撤销" }));
    try {
      await waitFor(() => expect(fixture.undone).toEqual([[first.name, a]]));
      await user.click(screen.getByRole("button", { name: "返回" }));
      await openGroup(user, group, second.name);
      await removeSelected(user, group, [a]);
      expect(await screen.findByRole("button", { name: "撤销" })).toBeTruthy();
      const chosen = screen.getByRole("checkbox", { name: `选择 ${b}.jpg` });
      await user.click(chosen);
      expect(shownPhotos()).toEqual([b]);

      await act(async () => release());
      await waitFor(() =>
        expect(Boolean(screen.queryByText(/甲组.*已撤销 1 张/) || shownPhotos().includes(a))).toBe(true),
      );
      expect(shownPhotos()).toEqual([b]);
      expect(screen.getByRole("checkbox", { name: `选择 ${b}.jpg` })).toBeChecked();
      expect([...fixture.groups.get(first.name)!]).toEqual([a]);
      expect([...fixture.groups.get(second.name)!]).toEqual([b]);
      expect(fixture.undone).toEqual([[first.name, a]]);
      expect(fixture.reads).toEqual([first.name, second.name]);
    } finally {
      release();
    }
  });

  it("does not let a receipt after reopening the same group undo a newer removal", async () => {
    let release = () => {};
    const delayed = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fixture = serveGroup(group, { initial: [a], holdUndoResponse: () => delayed });
    const user = userOf();
    await openGroups(user, group);
    await removeSelected(user, group, [a]);
    await user.click(await screen.findByRole("button", { name: "撤销" }));
    try {
      await waitFor(() => expect(fixture.undone).toEqual([[first.name, a]]));
      expect([...fixture.groups.get(first.name)!]).toEqual([a]);
      await user.click(screen.getByRole("button", { name: "返回" }));
      await openGroup(user, group, first.name);
      // The actual read sees the committed write before its reply arrives.
      expect(await screen.findByRole("button", { name: `查看 ${a}.jpg` })).toBeTruthy();
      await removeSelected(user, group, [a]);
      expect(await screen.findByRole("button", { name: "撤销" })).toBeTruthy();
      expect(fixture.removed).toEqual([
        [first.name, a],
        [first.name, a],
      ]);
      expect(shownPhotos()).toEqual([]);
      expect([...fixture.groups.get(first.name)!]).toEqual([]);

      await act(async () => release());
      // Wait for the component to process and report the actual reply.
      const receipt = await screen.findByText(/甲组.*已撤销 1 张/);
      expect(shownPhotos()).toEqual([]);
      expect(receipt).toHaveTextContent(`重新打开${group === "album" ? "相册" : "标签"}核对`);
      expect([...fixture.groups.get(first.name)!]).toEqual([]);
      expect(fixture.undone).toEqual([[first.name, a]]);
      expect(fixture.reads).toEqual([first.name, first.name]);
    } finally {
      release();
    }
  });

  it("names the verified write and how to re-read it when undo is clicked after reopening the group", async () => {
    const fixture = serveGroup(group);
    const user = userOf();
    await openGroups(user, group);
    await removeSelected(user, group, [a]);
    const undo = await screen.findByRole("button", { name: "撤销" });
    await user.click(screen.getByRole("button", { name: "返回" }));
    await openGroup(user, group, first.name);
    await user.click(await screen.findByRole("checkbox", { name: `选择 ${b}.jpg` }));
    expect(shownPhotos()).toEqual([b]);

    await user.click(undo);
    expect(await screen.findByText(/甲组.*已撤销 1 张/)).toHaveTextContent(
      `重新打开${group === "album" ? "相册" : "标签"}核对`,
    );
    expect(shownPhotos()).toEqual([b]);
    expect(screen.getByRole("checkbox", { name: `选择 ${b}.jpg` })).toBeChecked();
    expect(fixture.reads).toEqual([first.name, first.name]);
    expect(fixture.undone).toEqual([[first.name, a]]);

    // The selection toolbar hides Back, so the member first leaves selection.
    await user.click(screen.getByRole("checkbox", { name: `选择 ${b}.jpg` }));
    await user.click(screen.getByRole("button", { name: "返回" }));
    await openGroup(user, group, first.name);
    await waitFor(() => expect(shownPhotos()).toEqual(candidates));
    expect(fixture.reads).toEqual([first.name, first.name, first.name]);
    expect(fixture.undone).toEqual([[first.name, a]]);
  });
});

it("clears the old range anchor when a batch clears its unchanged selection", () => {
  const firstPhoto = asset(a);
  const lastFailed = asset(b);
  const newPhoto = asset("photo:next");
  const order = [firstPhoto, lastFailed, newPhoto];
  const { result } = renderHook(() => useSelection(order));

  act(() => result.current.toggle(firstPhoto, false));
  act(() => result.current.toggle(lastFailed, false));
  const started = result.current.selected;
  act(() => result.current.finishRemoval(started, [firstPhoto.id]));
  expect(result.current.selected.size).toBe(0);

  act(() => result.current.toggle(newPhoto, true));
  expect([...result.current.selected]).toEqual([newPhoto.id]);
});

it("keeps the newer range anchor when a removal and a photo toggle are batched", () => {
  const firstPhoto = asset(a);
  const newAnchor = asset(b);
  const middle = asset("photo:middle");
  const last = asset("photo:last");
  const { result } = renderHook(() => useSelection([firstPhoto, newAnchor, middle, last]));

  act(() => result.current.toggle(firstPhoto, false));
  const started = result.current.selected;
  act(() => {
    result.current.toggle(newAnchor, false);
    result.current.finishRemoval(started, [firstPhoto.id]);
  });
  expect([...result.current.selected]).toEqual([newAnchor.id]);

  act(() => result.current.toggle(last, true));
  expect([...result.current.selected]).toEqual([newAnchor.id, middle.id, last.id]);
});

it("keeps the range anchor when the same photo is deselected and reselected in a removal batch", () => {
  const firstPhoto = asset(a);
  const sameAnchor = asset(b);
  const middle = asset("photo:middle");
  const last = asset("photo:last");
  const { result } = renderHook(() => useSelection([firstPhoto, sameAnchor, middle, last]));

  act(() => result.current.toggle(firstPhoto, false));
  act(() => result.current.toggle(sameAnchor, false));
  const started = result.current.selected;
  act(() => {
    result.current.toggle(sameAnchor, false);
    result.current.toggle(sameAnchor, false);
    result.current.finishRemoval(started, [firstPhoto.id]);
  });
  expect([...result.current.selected]).toEqual([sameAnchor.id]);

  act(() => result.current.toggle(last, true));
  expect([...result.current.selected]).toEqual([sameAnchor.id, middle.id, last.id]);
});

it("resets a range anchor actually removed from a selection changed since the request", () => {
  const firstPhoto = asset(a);
  const retained = asset(b);
  const middle = asset("photo:middle");
  const last = asset("photo:last");
  const { result } = renderHook(() => useSelection([firstPhoto, retained, middle, last]));

  act(() => result.current.toggle(firstPhoto, false));
  const started = result.current.selected;
  act(() => result.current.toggle(retained, false));
  act(() => result.current.toggle(firstPhoto, false));
  act(() => result.current.toggle(firstPhoto, false));
  act(() => result.current.finishRemoval(started, [firstPhoto.id]));
  expect([...result.current.selected]).toEqual([retained.id]);

  act(() => result.current.toggle(last, true));
  expect([...result.current.selected]).toEqual([retained.id, last.id]);
});

it("resets the old anchor when two removal completions coalesce into one unchanged clear", () => {
  const firstPhoto = asset(a);
  const unremovedAnchor = asset(b);
  const middle = asset("photo:middle");
  const last = asset("photo:last");
  const { result } = renderHook(() => useSelection([firstPhoto, unremovedAnchor, middle, last]));

  act(() => result.current.toggle(firstPhoto, false));
  act(() => result.current.toggle(unremovedAnchor, false));
  const started = result.current.selected;
  act(() => {
    result.current.finishRemoval(started, [firstPhoto.id]);
    result.current.finishRemoval(started, []);
  });
  expect(result.current.selected.size).toBe(0);

  act(() => result.current.toggle(last, true));
  expect([...result.current.selected]).toEqual([last.id]);
});
