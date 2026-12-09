import { focusManager } from "@tanstack/react-query";
import { HttpResponse } from "msw";
import { afterEach, expect, it } from "vitest";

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
  const done = waitForPhotoUpload("up-1");
  await new Promise((resolve) => setTimeout(resolve, 1500));
  expect(asked).toBe(1);
  focusManager.setFocused(true);
  expect(await done).toMatchObject({ state: "done", assetId: "photo:a" });
});
