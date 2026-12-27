import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { afterEach, beforeEach, expect, it } from "vitest";

import { setSession } from "../api/client";
import { session } from "../test/fixtures";
import { asset, photosHandlers, privateLibrary } from "../test/handlers/photos";
import { sizedScrollers } from "../test/layout";
import { apiError, http, server } from "../test/server";
import { emptyPhotoTrash, purgePhoto } from "./api";
import { PhotosPanel } from "./PhotosPanel";

const bin = "/api/v1/photos/libraries/{libraryId}/trash";
const trashedAt = "2026-12-24T15:00:00.123456789Z";
const trashed = (id: string, when = trashedAt) =>
  asset(id, {
    trash: {
      trashedAt: when,
      trashedBy: "user:alice",
      purgeAfter: new Date(Date.now() + 3 * 86_400_000).toISOString(),
    },
  });

sizedScrollers();
beforeEach(() => {
  setSession(session({ id: "user:alice", username: "alice", role: "member" }, { csrfToken: "csrf-photo" }));
  server.use(...photosHandlers());
});
afterEach(() => {
  setSession();
  window.localStorage.clear();
});

async function openTrash() {
  const user = userEvent.setup();
  render(<PhotosPanel userId="user:alice" userName="alice" isAdmin={false} />);
  await user.click(await screen.findByRole("button", { name: "回收站" }));
  await screen.findByRole("button", { name: "查看 photo:a.jpg" });
  return user;
}

it("sends each exact trash time, reports partial success and reloads a photo trashed again", async () => {
  const later = "2026-12-24T15:00:00.123456790Z";
  let items = [trashed("photo:a"), trashed("photo:b", later)];
  const requests: Record<string, string> = {};
  server.use(
    http.get(bin, ({ response }) => response(200).json({ items, revision: "a".repeat(64) })),
    http.delete("/api/v1/photos/trash/{assetId}", ({ params, query, response }) => {
      requests[params.assetId] = query.get("trashedAt") ?? "";
      if (params.assetId === "photo:a") return response(204).empty();
      items = [{ ...trashed("photo:b", "2026-12-24T15:00:00.123456791Z"), name: "新版.jpg" }];
      return response(409).json(apiError("trash_changed"));
    }),
  );
  const user = await openTrash();
  await user.click(screen.getByRole("button", { name: "查看 photo:a.jpg" }));
  await user.click(screen.getByRole("button", { name: "查看 photo:b.jpg" }));
  await user.click(screen.getByRole("button", { name: "永久删除" }));
  const dialog = screen.getByRole("dialog", { name: "永久删除 2 张照片？" });
  await user.click(within(dialog).getByRole("button", { name: "永久删除" }));
  expect(await screen.findByText(/已永久删除 1 项，1 项未确认删除。回收站内容已变更/)).toBeTruthy();
  expect(await screen.findByRole("button", { name: "查看 新版.jpg" })).toBeTruthy();
  expect(requests).toEqual({ "photo:a": trashedAt, "photo:b": later });
});

it("confirms a fresh count and requires a new confirmation if the trash changes during the dialog", async () => {
  let items = [trashed("photo:a")];
  let revision = "a".repeat(64);
  const attempts: string[] = [];
  server.use(
    http.get(bin, ({ response }) => response(200).json({ items, revision })),
    http.delete(bin, ({ query, response }) => {
      const offered = query.get("revision");
      attempts.push(offered ?? "");
      if (offered !== revision) return response(409).json(apiError("trash_changed"));
      const purged = items.length;
      items = [];
      return response(200).json({ purged });
    }),
  );
  const user = await openTrash();
  const offered = "b".repeat(64);
  revision = offered;
  items.push(trashed("photo:b"));
  await user.click(screen.getByRole("button", { name: "清空" }));
  const first = within(await screen.findByRole("dialog", { name: "清空回收站？" }));
  expect(first.getByText(/2 张照片/)).toBeTruthy();
  revision = "c".repeat(64);
  items.push(trashed("photo:c"));
  await user.click(first.getByRole("button", { name: "清空回收站" }));
  expect(await screen.findByText(/回收站内容已变更.*重新确认/)).toBeTruthy();
  expect(await screen.findByRole("button", { name: "查看 photo:c.jpg" })).toBeTruthy();
  expect(attempts).toEqual([offered]);
  await user.click(screen.getByRole("button", { name: "清空" }));
  const second = within(await screen.findByRole("dialog", { name: "清空回收站？" }));
  expect(second.getByText(/3 张照片/)).toBeTruthy();
  await user.click(second.getByRole("button", { name: "清空回收站" }));
  expect(await screen.findByText("回收站是空的")).toBeTruthy();
  expect(attempts).toEqual([offered, revision]);
});

it("does not offer to empty an unversioned list or send a delete without its precondition", async () => {
  let deletes = 0;
  server.use(
    http.get(bin, ({ response }) => response.untyped(HttpResponse.json({ items: [trashed("photo:a")] }))),
    http.delete(bin, ({ response }) => {
      deletes++;
      return response(200).json({ purged: 1 });
    }),
    http.delete("/api/v1/photos/trash/{assetId}", ({ response }) => {
      deletes++;
      return response(204).empty();
    }),
  );
  const user = await openTrash();
  await user.click(screen.getByRole("button", { name: "清空" }));
  expect(await screen.findByText(/无法核对回收站内容/)).toBeTruthy();
  expect(screen.queryByRole("dialog", { name: "清空回收站？" })).toBeNull();
  await expect(purgePhoto(asset("photo:a"))).rejects.toMatchObject({ code: "trash_unverified" });
  await expect(emptyPhotoTrash(privateLibrary.id, "")).rejects.toMatchObject({ code: "trash_unverified" });
  expect(deletes).toBe(0);
});
