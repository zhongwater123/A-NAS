// Photo uploads a destination may resume after reload, as the transfer
// queue's tests send them: alice's a.mov to the photo library's tus endpoint,
// the addresses saved for it in localStorage, and the library answering tus.
import { HttpResponse, http } from "msw";

import { transfersHandlers } from "./handlers/transfers";
import { server } from "./server";

export const endpoint = "/api/v1/photos/uploads";
export const tus = { "Tus-Resumable": "1.0.0" };
export const metadata = { libraryId: "mine" };
export const content = "x".repeat(10);
export const lastModified = 1;

// resumableTarget sends to the photo library under a project's resumeKey;
// extra goes into its destination.
export const resumableTarget = (extra: Record<string, unknown> = {}) => ({
  spaceId: "",
  spaceKind: "private" as const,
  parentId: "",
  folders: [],
  destination: { endpoint, metadata, resumeKey: "work:a", ...extra },
});

export const photoFile = () => new File([content], "a.mov", { lastModified });

// presetUpload saves an address as an earlier page would have, under the
// fingerprint the queue computes for alice's a.mov.
export const presetUpload = (id: string, created = new Date(2026, 0, 1).toString(), key = id) =>
  localStorage.setItem(
    `tus::${JSON.stringify(["user:alice", endpoint, metadata, "work:a", "a.mov", content.length, lastModified])}::${key}`,
    JSON.stringify({ size: content.length, metadata: {}, creationTime: created, uploadUrl: `${endpoint}/${id}` }),
  );

// savedPaths are the paths of the addresses saved in localStorage, sorted.
export const savedPaths = () =>
  Object.keys(localStorage)
    .filter((key) => key.startsWith("tus::"))
    .map((key) => new URL((JSON.parse(localStorage.getItem(key)!) as { uploadUrl: string }).uploadUrl, location.href))
    .map((url) => url.pathname)
    .sort();

// photoNas answers tus as photosapi does. offsets holds what each upload has
// received; an upload missing from it is gone (404). head can answer a
// status of its own instead, and patch say how far a part went.
export function photoNas(
  options: {
    offsets?: Record<string, number>;
    head?: () => number | undefined;
    patch?: (id: string, offset: number) => Promise<number | undefined>;
  } = {},
) {
  const requests: string[] = [];
  const offsets: Record<string, number> = { ...options.offsets };
  let created = 0;
  server.use(
    ...transfersHandlers().handlers,
    http.post(`*${endpoint}`, () => {
      created += 1;
      const id = `up-${created}`;
      offsets[id] = 0;
      requests.push(`POST ${id}`);
      return new HttpResponse(null, { status: 201, headers: { ...tus, Location: `${endpoint}/${id}` } });
    }),
    http.head(`*${endpoint}/:id`, ({ params }) => {
      const id = String(params.id);
      requests.push(`HEAD ${id}`);
      const status = options.head?.();
      if (status) return new HttpResponse(null, { status, headers: tus });
      if (!(id in offsets)) return new HttpResponse(null, { status: 404, headers: tus });
      return new HttpResponse(null, {
        status: 200,
        headers: { ...tus, "Upload-Offset": String(offsets[id]), "Upload-Length": String(content.length) },
      });
    }),
    http.patch(`*${endpoint}/:id`, async ({ params, request }) => {
      const id = String(params.id);
      const offset = Number(request.headers.get("Upload-Offset"));
      requests.push(`PATCH ${id} @${offset}`);
      const taken = (await options.patch?.(id, offset)) ?? content.length;
      offsets[id] = taken;
      return new HttpResponse(null, { status: 204, headers: { ...tus, "Upload-Offset": String(taken) } });
    }),
  );
  return { requests, offsets };
}
