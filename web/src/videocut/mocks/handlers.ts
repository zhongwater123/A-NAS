// The MSW stand-ins for Venus's operations (#694): every operation of
// api/paths/videocut.yaml but the switch and the desktop's notices, which the
// desktop's own handlers answer. They are typed by the contract
// (api.generated.ts) and answer from a VenusFake, so the Web's tests go
// through the whole flow without VideoCut. The Fake preview asks them only
// for the operations VideoCut does not serve yet (standIns): once it serves
// one, add it to served and drop its 501 from the contract.
import { HttpResponse } from "msw";
import type { OpenApiHttpHandlers } from "openapi-msw";

import type { paths } from "../../api.generated";
import { catalog, FakeError, type VenusFake } from "./fake";

// A JPEG of one grey pixel, for every frame.
const FRAME = Uint8Array.from(
  atob(
    "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=",
  ),
  (c) => c.charCodeAt(0),
);

// binary is a media answer; the contract types no body for it, so it is a plain Response.
const binary = (
  contentType: string,
  body: BodyInit | null = new Uint8Array(0),
  headers: Record<string, string> = {},
): Response => new HttpResponse(body, { status: 200, headers: { "Content-Type": contentType, ...headers } });

// answer runs what the fake does and answers its error as VideoCut would.
async function answer(run: () => Response | Promise<Response>): Promise<Response> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof FakeError) {
      return HttpResponse.json({ error: { code: error.code, message: error.message } }, { status: error.status });
    }
    throw error;
  }
}

// partlyServed are operations VideoCut serves in part: the contract keeps
// 501 for the part it does not serve yet, and the Fake preview leaves them
// to the server all the same, so that one flow does not go half to the
// server and half to the stand-ins. Drop one from here with its 501.
export const partlyServed = new Set([
  // A project's own videos (#885); the sample's, made with the sample (#852 G7), are 501.
  // Until proxies are made (step 10a) every proxy is proxy_not_ready: the shot shows 加载中.
  "GET /api/v1/videocut/projects/{projectId}/assets/{assetId}/frame",
  "GET /api/v1/videocut/projects/{projectId}/assets/{assetId}/proxy",
]);

// served are the operations VideoCut serves, as "METHOD path": the Fake
// preview leaves them to the server. The contract declares 501 for every
// other, and for the part of partlyServed not served yet (handlers.test.ts).
export const served = new Set([
  ...partlyServed,
  "GET /api/v1/videocut/catalog",
  "GET /api/v1/videocut/songs/{songId}/audio",
  "GET /api/v1/videocut/projects",
  "POST /api/v1/videocut/projects",
  "GET /api/v1/videocut/projects/{projectId}",
  "DELETE /api/v1/videocut/projects/{projectId}",
  "POST /api/v1/videocut/projects/{projectId}/files",
  "POST /api/v1/videocut/projects/{projectId}/cancel-import",
  // With fileId (#780), and without: the film page's 本机文件 (M7-4, #880).
  "POST /api/v1/videocut/projects/{projectId}/assets",
  "DELETE /api/v1/videocut/projects/{projectId}/files/{fileId}",
  "GET /api/v1/videocut/projects/{projectId}/files/{fileId}/thumbnail",
  "PUT /api/v1/videocut/projects/{projectId}/files/{fileId}/thumbnail",
  "PATCH /api/v1/videocut/projects/{projectId}/selection",
  "PATCH /api/v1/videocut/projects/{projectId}/settings",
  "POST /api/v1/videocut/projects/{projectId}/song/import",
  "GET /api/v1/videocut/projects/{projectId}/song/audio",
  "POST /api/v1/videocut/projects/{projectId}/heartbeat",
  "POST /api/v1/videocut/projects/{projectId}/generate",
  "POST /api/v1/videocut/projects/{projectId}/resume",
  // The timeline (#883), the export and film (#886), the candidates and videos
  // (#884); the sample's are the ones installed on the NAS, its film rendered
  // in advance (#852 G7).
  "GET /api/v1/videocut/projects/{projectId}/timeline",
  "POST /api/v1/videocut/projects/{projectId}/export",
  "GET /api/v1/videocut/projects/{projectId}/film",
  "GET /api/v1/videocut/projects/{projectId}/slots/{slot}/candidates",
  "GET /api/v1/videocut/projects/{projectId}/tags",
  "GET /api/v1/videocut/projects/{projectId}/assets",
  // Edits, undo and redo (#884): the sample's are sample_read_only.
  "POST /api/v1/videocut/projects/{projectId}/timeline/edits",
  "POST /api/v1/videocut/projects/{projectId}/timeline/undo",
  "POST /api/v1/videocut/projects/{projectId}/timeline/redo",
  // #852: the song's parts and slots while generating, and retrying a failed project.
  "GET /api/v1/videocut/projects/{projectId}/song",
  "POST /api/v1/videocut/projects/{projectId}/retry",
  "POST /api/v1/videocut/projects/{projectId}/prepare",
  // #877: the film page's events.
  "POST /api/v1/videocut/projects/{projectId}/events",
  // The assistant (#887): a sentence answers 503 assistant_unavailable
  // until the model is connected (12e), which the page says as 这次没查到.
  "GET /api/v1/videocut/assistant",
  "POST /api/v1/videocut/projects/{projectId}/assistant",
  "POST /api/v1/videocut/projects/{projectId}/assistant/{messageId}/rating",
  // 12e: the page leaving an opening of the film page (决策 9).
  "DELETE /api/v1/videocut/projects/{projectId}/assistant/conversations/{conversationId}",
  // 12-08: reaching the member's model ahead for an opening.
  "PUT /api/v1/videocut/projects/{projectId}/assistant/conversations/{conversationId}",
]);

// operationOf is a handler's operation as "METHOD path", the contract's way.
export const operationOf = ({ info }: { info: { method: unknown; path: unknown } }) =>
  `${String(info.method)} ${String(info.path)
    .replace(/^https?:\/\/[^/]+/, "")
    .replace(/:(\w+)/g, "{$1}")}`;

// standIns are the handlers the Fake preview asks first: the operations
// VideoCut does not serve yet.
export function standIns(fake: VenusFake, http: OpenApiHttpHandlers<paths>) {
  return videocutHandlers(fake, http).filter((handler) => !served.has(operationOf(handler)));
}

export function videocutHandlers(fake: VenusFake, http: OpenApiHttpHandlers<paths>) {
  return [
    http.get("/api/v1/videocut/catalog", ({ response }) => response(200).json(catalog)),
    http.get("/api/v1/videocut/songs/{songId}/audio", ({ params }) =>
      answer(() => {
        if (!catalog.songs.some((song) => song.id === params.songId)) throw new FakeError(404, "not_found");
        return binary("audio/mpeg");
      }),
    ),
    http.get("/api/v1/videocut/projects", ({ response }) => response(200).json(fake.list())),
    http.post("/api/v1/videocut/projects", ({ request, response }) =>
      answer(async () => {
        const body = await request.json();
        const { project, created } = fake.create(
          body.requestKey,
          body.files,
          body.importDraftId,
          "folderName" in body && typeof body.folderName === "string" ? body.folderName : undefined,
        );
        return created ? response(201).json(project) : response(200).json(project);
      }),
    ),
    http.get("/api/v1/videocut/projects/{projectId}", ({ params, response }) =>
      answer(() => response(200).json(fake.project(params.projectId))),
    ),
    http.delete("/api/v1/videocut/projects/{projectId}", ({ params, response }) =>
      answer(() => {
        fake.remove(params.projectId);
        return response(204).empty();
      }),
    ),
    http.post("/api/v1/videocut/projects/{projectId}/cancel-import", ({ params, request, response }) =>
      answer(async () => {
        const project = fake.cancelImport(params.projectId, (await request.json()).fileIds);
        return project ? response(200).json(project) : response(204).empty();
      }),
    ),
    http.post("/api/v1/videocut/projects/{projectId}/files", ({ params, request, response }) =>
      answer(async () => response(200).json(fake.addFiles(params.projectId, (await request.json()).files))),
    ),
    http.delete("/api/v1/videocut/projects/{projectId}/files/{fileId}", ({ params, request, response }) =>
      answer(() => {
        const ignoreAllFailed = new URL(request.url).searchParams.get("ignoreAllFailed") === "true";
        const project = fake.removeFile(params.projectId, params.fileId, ignoreAllFailed);
        return project ? response(200).json(project) : response(204).empty();
      }),
    ),
    http.get("/api/v1/videocut/projects/{projectId}/files/{fileId}/thumbnail", ({ params }) =>
      answer(() => binary("image/jpeg", fake.thumbnail(params.projectId, params.fileId))),
    ),
    http.put("/api/v1/videocut/projects/{projectId}/files/{fileId}/thumbnail", ({ params, request, response }) =>
      answer(async () => {
        fake.putThumbnail(params.projectId, params.fileId, await request.arrayBuffer());
        return response(204).empty();
      }),
    ),
    http.patch("/api/v1/videocut/projects/{projectId}/selection", ({ params, request, response }) =>
      answer(async () => response(200).json(fake.select(params.projectId, (await request.json()).files))),
    ),
    http.patch("/api/v1/videocut/projects/{projectId}/settings", ({ params, request, response }) =>
      answer(async () => response(200).json(fake.settings(params.projectId, await request.json()))),
    ),
    http.get("/api/v1/videocut/projects/{projectId}/song", ({ params, response }) =>
      answer(() => response(200).json(fake.songStructure(params.projectId))),
    ),
    http.post("/api/v1/videocut/projects/{projectId}/song/import", ({ params, query, response }) =>
      answer(() => {
        const name = query.get("name") ?? "导入的歌";
        // The server names the song by its file without the extension, both
        // trimmed (venusSongTitle, #952 P2-9).
        const file = name.trim();
        const title = file.replace(/\.(mp3|m4a|wav|flac)$/i, "").trim() || file;
        return response(200).json(fake.chooseSong(params.projectId, { source: "imported", id: `song:${name}`, title }));
      }),
    ),
    http.get("/api/v1/videocut/projects/{projectId}/song/audio", ({ params }) =>
      answer(() => {
        fake.songAudio(params.projectId);
        return binary("audio/mpeg");
      }),
    ),
    http.post("/api/v1/videocut/projects/{projectId}/heartbeat", ({ params, request, response }) =>
      answer(() => {
        const query = new URL(request.url).searchParams;
        const leaving = query.get("leaving");
        const attempt = query.has("uploadAttempt") || leaving !== null ? Number(query.get("uploadAttempt")) : undefined;
        if (
          (attempt !== undefined && (!Number.isSafeInteger(attempt) || attempt < 1)) ||
          (leaving !== null && leaving !== "true" && leaving !== "false")
        ) {
          throw new FakeError(400, "validation_failed");
        }
        fake.heartbeat(params.projectId, attempt, leaving === "true");
        return response(204).empty();
      }),
    ),
    http.post("/api/v1/videocut/projects/{projectId}/generate", ({ params, request, response }) =>
      answer(async () => response(200).json(fake.generate(params.projectId, (await request.json()).requestKey))),
    ),
    http.post("/api/v1/videocut/projects/{projectId}/resume", ({ params, request, response }) =>
      answer(async () => {
        const query = new URL(request.url).searchParams;
        const requestKey = query.get("requestKey") ?? undefined;
        if (requestKey && (requestKey.length > 128 || /\p{Cc}/u.test(requestKey)))
          throw new FakeError(400, "validation_failed");
        const rawAttempt = query.get("uploadAttempt");
        const attempt = rawAttempt === null ? undefined : Number(rawAttempt);
        if (attempt !== undefined && (!/^\d+$/.test(rawAttempt ?? "") || !Number.isSafeInteger(attempt)))
          throw new FakeError(400, "validation_failed");
        const body = await request.text();
        return response(200).json(
          fake.resume(params.projectId, requestKey, attempt, body ? JSON.parse(body) : undefined),
        );
      }),
    ),
    http.post("/api/v1/videocut/projects/{projectId}/retry", ({ params, response }) =>
      answer(() => response(200).json(fake.retry(params.projectId))),
    ),
    http.post("/api/v1/videocut/projects/{projectId}/prepare", ({ params, response }) =>
      answer(() => response(200).json(fake.prepareFailed(params.projectId))),
    ),
    http.get("/api/v1/videocut/projects/{projectId}/assets", ({ params, response }) =>
      answer(() => response(200).json({ items: fake.assetsOf(params.projectId) })),
    ),
    http.post("/api/v1/videocut/projects/{projectId}/assets", ({ params, request, response }) =>
      answer(async () => {
        const body = await request.json();
        return response(200).json(fake.addVideo(params.projectId, body.requestKey, body.assetId, body.fileId));
      }),
    ),
    http.get("/api/v1/videocut/projects/{projectId}/assets/{assetId}/proxy", ({ params }) =>
      answer(() => {
        fake.proxy(params.projectId, params.assetId);
        return binary("video/mp4");
      }),
    ),
    http.get("/api/v1/videocut/projects/{projectId}/assets/{assetId}/frame", ({ params }) =>
      answer(() => {
        fake.media(params.projectId, params.assetId);
        return binary("image/jpeg", FRAME);
      }),
    ),
    http.get("/api/v1/videocut/projects/{projectId}/timeline", ({ params, response }) =>
      answer(() => response(200).json(fake.timeline(params.projectId))),
    ),
    http.post("/api/v1/videocut/projects/{projectId}/timeline/edits", ({ params, request, response }) =>
      answer(async () => {
        const body = await request.json();
        return response(200).json(fake.edit(params.projectId, body.baseRevision, body.edit));
      }),
    ),
    http.post("/api/v1/videocut/projects/{projectId}/timeline/undo", ({ params, request, response }) =>
      answer(async () => response(200).json(fake.undo(params.projectId, (await request.json()).baseRevision))),
    ),
    http.post("/api/v1/videocut/projects/{projectId}/timeline/redo", ({ params, request, response }) =>
      answer(async () => response(200).json(fake.redo(params.projectId, (await request.json()).baseRevision))),
    ),
    http.get("/api/v1/videocut/projects/{projectId}/slots/{slot}/candidates", ({ params, request, response }) =>
      answer(() =>
        response(200).json(
          fake.candidates(
            params.projectId,
            Number(params.slot),
            new URL(request.url).searchParams.get("distinctAssets") === "true",
            new URL(request.url).searchParams.get("tag") ?? undefined,
          ),
        ),
      ),
    ),
    http.get("/api/v1/videocut/projects/{projectId}/tags", ({ params, response }) =>
      answer(() => response(200).json(fake.tags(params.projectId))),
    ),
    http.get("/api/v1/videocut/assistant", ({ response }) => response(200).json({ search: fake.search })),
    http.post("/api/v1/videocut/projects/{projectId}/assistant", ({ params, request, response }) =>
      answer(async () => {
        const body = await request.json();
        return response(200).json(
          fake.ask(params.projectId, body.text, body.slot, "distinctAssets" in body && body.distinctAssets === true),
        );
      }),
    ),
    http.delete(
      "/api/v1/videocut/projects/{projectId}/assistant/conversations/{conversationId}",
      ({ params, response }) =>
        answer(() => {
          fake.leave(params.projectId, params.conversationId);
          return response(204).empty();
        }),
    ),
    http.put("/api/v1/videocut/projects/{projectId}/assistant/conversations/{conversationId}", ({ params, response }) =>
      answer(() => {
        fake.warm(params.projectId, params.conversationId);
        return response(204).empty();
      }),
    ),
    http.post("/api/v1/videocut/projects/{projectId}/assistant/{messageId}/rating", ({ params, request, response }) =>
      answer(async () => {
        fake.rate(params.projectId, params.messageId, await request.json());
        return response(204).empty();
      }),
    ),
    http.post("/api/v1/videocut/projects/{projectId}/events", ({ params, request, response }) =>
      answer(async () => {
        const body = await request.json();
        fake.reportEvents(params.projectId, body.requestKey, body.events);
        return response(204).empty();
      }),
    ),
    http.post("/api/v1/videocut/projects/{projectId}/export", ({ params, request, response }) =>
      answer(async () => response(200).json(fake.export(params.projectId, (await request.json()).requestKey))),
    ),
    http.get("/api/v1/videocut/projects/{projectId}/film", ({ params }) =>
      answer(() => {
        fake.film(params.projectId);
        return binary("video/mp4", undefined, { "Content-Disposition": 'attachment; filename="film.mp4"' });
      }),
    ),
  ];
}
