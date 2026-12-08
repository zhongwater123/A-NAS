import { focusManager } from "@tanstack/react-query";
import { HttpResponse } from "msw";
import { afterEach, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import { session } from "../test/fixtures";
import { http, server } from "../test/server";
import { waitForPhotoUpload } from "./api";

afterEach(() => {
  focusManager.setFocused(undefined);
  setSession();
});

it("goes on asking about an upload once a hidden page shows again", async () => {
  setSession(session({ id: "user:alice", username: "alice", role: "member" }));
  vi.useFakeTimers();
  let asked = 0;
  server.use(
    http.get("/api/v1/photos/uploads/{uploadId}", ({ params, response }) => {
      asked += 1;
      return asked === 1
        ? HttpResponse.error()
        : response(200).json({
            id: params.uploadId,
            state: "done",
            offset: 3,
            size: 3,
            reused: false,
            assetId: "photo:a",
          });
    }),
  );
  // The page is hidden while the first answer fails: the retry pauses.
  focusManager.setFocused(false);
  const controller = new AbortController();
  const done = waitForPhotoUpload("up-1", controller.signal);
  try {
    await vi.waitFor(() => expect(asked).toBe(1));
    await vi.advanceTimersByTimeAsync(1500);
    expect(asked).toBe(1);
    focusManager.setFocused(true);
    expect(await done).toMatchObject({ state: "done", assetId: "photo:a" });
    expect(asked).toBe(2);
  } finally {
    controller.abort();
    await done.catch(() => undefined);
    vi.useRealTimers();
  }
});

it.each(["done", "failed"] as const)("stops polling after the import is %s", async (state) => {
  setSession(session({ id: "user:alice", username: "alice", role: "member" }));
  vi.useFakeTimers();
  const terminal =
    state === "done"
      ? { state, assetId: "photo:a" }
      : { state, error: { code: "internal_error", message: "the upload could not be imported" } };
  let asked = 0;
  server.use(
    http.get("/api/v1/photos/uploads/{uploadId}", ({ params, response }) => {
      asked += 1;
      const upload = { id: params.uploadId, offset: 3, size: 3, reused: false };
      return response(200).json(asked === 1 ? { ...upload, state: "importing" } : { ...upload, ...terminal });
    }),
  );
  const controller = new AbortController();
  const done = waitForPhotoUpload("up-terminal", controller.signal);
  try {
    await vi.waitFor(() => expect(asked).toBe(1));
    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => expect(asked).toBe(2));
    await expect(done).resolves.toMatchObject(terminal);
    await vi.advanceTimersByTimeAsync(2500);
    expect(asked).toBe(2);
  } finally {
    controller.abort();
    await done.catch(() => undefined);
    vi.useRealTimers();
  }
});
