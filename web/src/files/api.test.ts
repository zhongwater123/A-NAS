import { HttpResponse } from "msw";
import { describe, expect, it, vi } from "vitest";

import { entry, filesHandlers, folder, ownSpace, sharedSpace } from "../test/handlers/files";
import { trashItem } from "../test/handlers/trash";
import { http, server } from "../test/server";
import { listEntries, unconfirmedFileReceipt } from "./api";
import { copyFile, deleteFile, moveFile } from "./mutationReceipts";

describe("folder listings", () => {
  it("come with folders first, in the file manager's name order", async () => {
    // A file listed first, and 文档 before 旅行照片 by code point; by pinyin it
    // comes after. compareNames has its own tests for numbers and case.
    server.use(...filesHandlers({ entries: [entry("a.txt"), folder("文档"), folder("旅行照片")] }));
    expect((await listEntries(sharedSpace.id)).map((item) => item.name)).toEqual(["旅行照片", "文档", "a.txt"]);
  });
});

describe("file write receipts", () => {
  const source = entry("source.bin", { spaceId: ownSpace.id });
  const target = entry("destination.bin", { id: "file:placed", spaceId: sharedSpace.id, parentId: "folder:target" });

  it.each([
    { change: "wrong folder", body: { ...target, parentId: "folder:other" } },
    { change: "wrong identity", body: { ...target, id: source.id } },
    { change: "wrong target space", body: { ...target, spaceId: ownSpace.id } },
    { change: "wrong target name", body: { ...target, name: "other.bin" } },
    { change: "invalid date", body: { ...target, modifiedAt: "not-a-date" } },
    { change: "wrong kind", body: { ...target, kind: "directory" } },
  ])("cannot confirm a copy with $change", async ({ body }) => {
    server.use(
      http.post("/api/v1/files/{fileId}/copies", ({ response }) =>
        response.untyped(HttpResponse.json(body, { status: 201 })),
      ),
    );
    await expect(copyFile(source, "folder:target", "destination.bin", sharedSpace.id)).rejects.toSatisfy(
      unconfirmedFileReceipt,
    );
  });

  it("accepts an omitted or empty root parent, but requires the original ID for a same-space move", async () => {
    const placed = { ...source, name: "renamed.bin" };
    let after = placed;
    server.use(http.patch("/api/v1/files/{fileId}", ({ response }) => response(200).json(after)));
    await expect(moveFile(source, "", placed.name)).resolves.toEqual(placed);
    after = { ...placed, parentId: "" };
    await expect(moveFile(source, "", placed.name)).resolves.toEqual(after);
    after = { ...placed, id: "file:different" };
    await expect(moveFile(source, "", placed.name)).rejects.toSatisfy(unconfirmedFileReceipt);
  });

  it("requires the trash entry of the selected file, under its current name and folder", async () => {
    const item = trashItem(source.name, { entryId: source.id, spaceId: source.spaceId, originalPath: "文档" });
    let after = item;
    server.use(http.delete("/api/v1/files/{fileId}", ({ response }) => response(200).json(after)));
    await expect(deleteFile(source)).resolves.toEqual(item);
    after = { ...item, entryId: "file:other" };
    await expect(deleteFile(source)).rejects.toSatisfy(unconfirmedFileReceipt);
    // Another member renamed the file or its folder after the listing.
    after = { ...item, name: "改过名.bin", originalPath: "另一处" };
    await expect(deleteFile(source)).resolves.toEqual(after);
  });

  it.each([new TypeError("response stream closed"), new DOMException("response stream aborted", "AbortError")])(
    "distinguishes a broken success body ($name) from a connection with no response",
    async (interruption) => {
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.error(interruption);
        },
      });
      const fetch = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(new Response(body, { status: 201 }))
        .mockRejectedValueOnce(new TypeError("connection closed"));
      try {
        const copy = () => copyFile(source, "folder:target", "destination.bin", sharedSpace.id);
        await expect(copy()).rejects.toMatchObject({ status: 201, code: "file_receipt_unconfirmed" });
        await expect(copy()).rejects.toMatchObject({ status: 0, code: "network_error" });
      } finally {
        fetch.mockRestore();
      }
    },
  );
});
