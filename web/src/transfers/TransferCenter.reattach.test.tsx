import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tus = vi.hoisted(() => {
  class FakeUpload {
    done = Promise.resolve();
    constructor(
      readonly file: File,
      readonly options: { uploadUrl?: string | null; endpoint?: string | null },
    ) {
      uploads.push(this);
    }
    start() {
      this.done = this.resume();
    }
    abort() {
      return Promise.resolve();
    }
    // The Node tus build cannot stream jsdom Files. Send one simulated part
    // using the URL the real store selected and the offset its HEAD returned.
    private async resume() {
      if (!this.options.uploadUrl) throw new Error("Expected a known upload address, not a new upload");
      const url = new URL(this.options.uploadUrl, window.location.href);
      const head = await fetch(url, { method: "HEAD" });
      const offset = Number(head.headers.get("Upload-Offset"));
      const part = await new Promise<ArrayBuffer>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as ArrayBuffer);
        reader.onerror = () => reject(reader.error);
        reader.readAsArrayBuffer(this.file.slice(offset));
      });
      const patch = await fetch(url, {
        method: "PATCH",
        headers: { "Upload-Offset": String(offset) },
        body: new Uint8Array(part),
      });
      if (!head.ok || !patch.ok) throw new Error("The synthetic NAS did not accept the part");
    }
  }
  const uploads: FakeUpload[] = [];
  return { FakeUpload, uploads };
});
vi.mock("tus-js-client", () => ({ Upload: tus.FakeUpload }));

import type { Transfer } from "../api.generated";
import { transfer, transfersHandlers } from "../test/handlers/transfers";
import { server } from "../test/server";
import { transferStore } from "./store";
import { TransferCenter } from "./TransferCenter";

const originalTime = 7;
const interrupted = (id: string, name: string, lastModified: number | undefined = originalTime) =>
  transfer({
    id,
    name,
    direction: "upload",
    location: { spaceId: "space:shared", spaceKind: "shared", folders: [{ id: `folder:${id}`, name: id }] },
    state: "interrupted",
    totalBytes: 8,
    transferredBytes: 4,
    lastModified,
    contentUrl: undefined,
    finishedAt: undefined,
  });

function file(name: string, bytes: string, lastModified = originalTime) {
  return new File([bytes], name, { lastModified });
}

function serve(records: Transfer[]) {
  const prefixes = new Map(records.map((record) => [record.id, record.id.at(-1)!.repeat(record.transferredBytes)]));
  const requests: { method: "HEAD" | "PATCH"; id: string; offset: number }[] = [];
  const transfers = transfersHandlers(() => records);
  server.use(
    ...transfers.handlers,
    http.head("/api/v1/uploads/:id", ({ params }) => {
      const id = String(params.id);
      const offset = prefixes.get(id)?.length ?? 0;
      requests.push({ method: "HEAD", id, offset });
      return new HttpResponse(null, { status: 200, headers: { "Upload-Offset": String(offset) } });
    }),
    http.patch("/api/v1/uploads/:id", async ({ params, request }) => {
      const id = String(params.id);
      const offset = Number(request.headers.get("Upload-Offset"));
      requests.push({ method: "PATCH", id, offset });
      prefixes.set(id, (prefixes.get(id) ?? "") + (await request.text()));
      return new HttpResponse(null, { status: 204 });
    }),
  );
  return { prefixes, requests, otherWrites: transfers.sent };
}

async function pick(files: File[]) {
  transferStore.attach("user:alice");
  const noop = () => undefined;
  render(<TransferCenter onOpenFiles={noop} onOpenLocation={noop} />);
  const banner = await screen.findByRole("status");
  const input = banner.querySelector<HTMLInputElement>('input[type="file"]');
  expect(within(banner).getByRole("button", { name: "选择文件继续" })).toBeInTheDocument();
  await userEvent.setup().upload(input!, files);
  await Promise.all(tus.uploads.map((upload) => upload.done));
}

beforeEach(() => {
  tus.uploads.length = 0;
});
afterEach(() => transferStore.reset());

describe("selecting files to resume across pages", () => {
  it.each([false, true])(
    "does not switch tasks while the picker is open (previously ambiguous: %s)",
    async (ambiguous) => {
      const records = [interrupted("old-A", "same.bin")];
      if (ambiguous) records.push(interrupted("old-B", "same.bin"));
      const nas = serve(records);
      transferStore.attach("user:alice");
      const noop = () => undefined;
      render(<TransferCenter onOpenFiles={noop} onOpenLocation={noop} />);
      const banner = await screen.findByRole("status");
      const input = banner.querySelector<HTMLInputElement>('input[type="file"]')!;
      await userEvent.setup().click(within(banner).getByRole("button", { name: "选择文件继续" }));
      records.splice(0, records.length, interrupted("old-B", "same.bin"));
      await act(async () => {
        await transferStore.refresh();
      });
      expect(transferStore.getSnapshot().server[0].id).toBe("old-B");
      fireEvent.change(input, { target: { files: [file("same.bin", "AAAAaaaa")] } });
      await Promise.all(tus.uploads.map((upload) => upload.done));
      expect(nas.requests).toEqual([]);
      expect(transferStore.getSnapshot().uploads).toHaveLength(0);
      expect(screen.getByText(/未继续/)).toBeInTheDocument();
    },
  );

  it.each([
    ["B", "A"],
    ["A", "B"],
  ])("never guesses between the colliding %s and %s folders", async (first, second) => {
    const pending = [interrupted(`old-${first}`, "same.bin"), interrupted(`old-${second}`, "same.bin")];
    // Legacy C has no mtime in the record. Its sole file still resumes.
    const unique = { ...interrupted("old-C", "only.bin"), lastModified: undefined };
    const nas = serve([...pending, unique]);
    await pick([
      file("same.bin", second.repeat(4) + second.toLowerCase().repeat(4)),
      file("same.bin", first.repeat(4) + first.toLowerCase().repeat(4)),
      file("only.bin", "CCCCcccc"),
      file("unrelated.bin", "12345678"),
    ]);

    expect(nas.prefixes.get("old-A")).toBe("AAAA");
    expect(nas.prefixes.get("old-B")).toBe("BBBB");
    expect(nas.prefixes.get("old-C")).toBe("CCCCcccc");
    expect(nas.requests).toEqual([
      { method: "HEAD", id: "old-C", offset: 4 },
      { method: "PATCH", id: "old-C", offset: 4 },
    ]);
    expect(nas.otherWrites).toEqual([]);
    expect(transferStore.getSnapshot().uploads).toMatchObject([{ transferId: "old-C", transferred: 4 }]);
    expect(tus.uploads[0].options).toMatchObject({ endpoint: null, uploadUrl: "/api/v1/uploads/old-C" });
    expect(screen.getByText(/2 个上传在上次中断/)).toBeInTheDocument();
    expect(screen.getByText(/已继续 1 个上传/)).toHaveTextContent("2 个文件无法与中断的上传一一对应");
    expect(screen.getByText(/已继续 1 个上传/)).toHaveTextContent("1 个文件与中断的上传不匹配");
    expect(screen.getByText(/已继续 1 个上传/)).toHaveTextContent("已有进度仍保留");
  });

  it("does not use a unique NAS row when two selected files could continue it", async () => {
    const nas = serve([interrupted("old-A", "same.bin")]);
    await pick([file("same.bin", "AAAAaaaa"), file("same.bin", "BBBBbbbb")]);

    expect(nas.requests).toEqual([]);
    expect(nas.prefixes.get("old-A")).toBe("AAAA");
    expect(transferStore.getSnapshot().uploads).toEqual([]);
    expect(screen.getByText(/2 个文件无法与中断的上传一一对应/)).toBeInTheDocument();
  });

  it("does not treat an older record without mtime as evidence against a competing exact match", async () => {
    const nas = serve([
      interrupted("old-A", "same.bin"),
      { ...interrupted("old-B", "same.bin"), lastModified: undefined },
    ]);
    await pick([file("same.bin", "AAAAaaaa")]);

    expect(nas.requests).toEqual([]);
    expect(transferStore.getSnapshot().uploads).toEqual([]);
    expect(screen.getByText(/1 个文件无法与中断的上传一一对应/)).toBeInTheDocument();
  });
});
