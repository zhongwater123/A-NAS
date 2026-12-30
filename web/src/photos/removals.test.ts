// What taking photos out of a group rests on: a confirmed 撤销, a selection
// that outlives the removal, and batches that end with the sign-in.
import { act, renderHook } from "@testing-library/react";
import { HttpResponse, type JsonBodyType } from "msw";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import { deferred } from "../test/deferred";
import { session } from "../test/fixtures";
import { asset } from "../test/handlers/photos";
import { http, server } from "../test/server";
import { runEach } from "./model";
import { useSelection } from "./selection";
import { undoRemoveFromAlbum, undoRemovePhotoTag } from "./undoReceipts";

const alice = session({ id: "user:alice", username: "alice", role: "member" }, { csrfToken: "csrf-photo" });
beforeEach(() => setSession(alice));
afterEach(() => setSession());

const removed = asset("photo:a");
const albums = [{ id: "album:trip", name: "旅行" }];
const back = asset("photo:a", { albums, tags: ["旅行"] });
const trash = { trashedAt: "2026-12-01T00:00:00Z", trashedBy: "user:alice", purgeAfter: "2026-12-16T00:00:00Z" };

const replies: Array<{ reply: string; body?: JsonBodyType; status?: number; confirms?: boolean }> = [
  { reply: "the photo, in the group again", body: back, confirms: true },
  { reply: "202", body: back, status: 202 },
  { reply: "204", status: 204 },
  { reply: "null", body: null },
  { reply: "only which photo it was", body: { id: removed.id, libraryId: removed.libraryId } },
  { reply: "a photo with an invalid field", body: { ...back, width: "4000" } },
  { reply: "another photo", body: { ...back, id: "photo:b" } },
  { reply: "a photo of another library", body: { ...back, libraryId: "library:shared" } },
  { reply: "a photo imported at another time", body: { ...back, importedAt: "2026-10-08T09:00:01Z" } },
  { reply: "a photo in the trash", body: { ...back, trash } },
  {
    reply: "a photo in another group only",
    body: { ...back, albums: [{ id: "album:home", name: "家" }], tags: ["家"] },
  },
];
it.each(replies)("takes $reply as an answer to 撤销 for what it is", async ({ body, status = 200, confirms }) => {
  const answer = () => (status === 204 ? new HttpResponse(null, { status }) : HttpResponse.json(body, { status }));
  server.use(
    http.untyped.post("/api/v1/photos/albums/album%3Atrip/assets", answer),
    http.untyped.post("/api/v1/photos/assets/photo%3Aa/tags", answer),
  );
  for (const undo of [undoRemoveFromAlbum("album:trip", removed), undoRemovePhotoTag("旅行", removed)])
    if (confirms) expect(await undo).toEqual(back);
    else await expect(undo).rejects.toMatchObject({ code: "malformed_response" });
});

it("keeps a photo chosen while another is being taken out", () => {
  const other = asset("photo:b");
  const { result } = renderHook(() => useSelection([removed, other]));
  act(() => result.current.toggle(removed, false));
  const started = result.current.selected;
  act(() => result.current.toggle(other, false));
  act(() => result.current.finishRemoval(started, [removed.id]));
  expect([...result.current.selected]).toEqual([other.id]);
});

it("sends no more of a batch once another member signed in", async () => {
  const held = deferred();
  const write = vi.fn(() => held.promise);
  const batch = runEach([1, 2, 3, 4], write);
  expect(write).toHaveBeenCalledTimes(3);
  setSession(session({ id: "user:bob", username: "bob", role: "member" }, { csrfToken: "csrf-bob" }));
  held.resolve();
  await batch;
  expect(write).toHaveBeenCalledTimes(3);
});
