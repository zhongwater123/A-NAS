import { act, waitFor } from "@testing-library/react";
import { expect } from "vitest";

import type { TransferLocation } from "./api";
import { transferStore, type UploadTarget } from "./store";

// FakeUpload stands in for tus-js-client, whose Node build cannot read a jsdom
// File: a test gives the NAS's answers itself. A test file replaces the client
// with vi.mock("tus-js-client", …).
export class FakeUpload {
  url: string | null;
  constructor(
    readonly file: File,
    readonly options: Record<string, any>,
  ) {
    this.url = options.uploadUrl ?? null;
    uploads.push(this);
  }
  start() {}
  abort() {
    return Promise.resolve();
  }
  created(id: string) {
    this.url = `http://nas/api/v1/uploads/${id}`;
    this.options.onUploadUrlAvailable();
  }
  // fail answers with an error, or with nothing when status is 0.
  fail(method: string, status: number, code: string, receipt?: string) {
    this.options.onError(
      Object.assign(new Error(code), {
        originalRequest: { getMethod: () => method },
        originalResponse: status
          ? {
              getStatus: () => status,
              getBody: () => JSON.stringify({ error: { code, message: code } }),
              getHeader: (name: string) => (name === "Upload-Receipt-State" ? receipt : undefined),
            }
          : null,
      }),
    );
  }
}

// uploads are those the queue started, in order.
export const uploads: FakeUpload[] = [];

export const location: TransferLocation = {
  spaceId: "space:shared",
  spaceKind: "shared",
  folders: [{ id: "file:photos", name: "照片" }],
};
export const target: UploadTarget = { ...location, parentId: "file:photos" };

// send queues files of ten bytes as one batch and returns the uploads that
// started, at most three.
export async function send(names: Array<string | File>, to = target) {
  const before = uploads.length;
  const files = names.map((name) => ({ file: typeof name === "string" ? new File(["0123456789"], name) : name }));
  act(() => void transferStore.enqueue(files, to));
  await waitFor(() => expect(uploads).toHaveLength(before + Math.min(3, files.length)));
  return uploads.slice(before);
}
