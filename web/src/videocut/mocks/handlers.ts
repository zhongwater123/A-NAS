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
      return HttpResponse.json({ error: { code: error.code, message: error.code } }, { status: error.status });
    }
    throw error;
  }
}

// served are the operations VideoCut serves, as "METHOD path": the Fake
// preview leaves them to the server. The contract declares 501 for every
// other (handlers.test.ts).
export const served = new Set([
  "GET /api/v1/videocut/catalog",
  "GET /api/v1/videocut/songs/{songId}/audio",
  "GET /api/v1/videocut/projects",
  "POST /api/v1/videocut/projects",
  "GET /api/v1/videocut/projects/{projectId}",
  "DELETE /api/v1/videocut/projects/{projectId}",
  "POST /api/v1/videocut/projects/{projectId}/files",
  "DELETE /api/v1/videocut/projects/{projectId}/files/{fileId}",
  "PATCH /api/v1/videocut/projects/{projectId}/selection",
  "PATCH /api/v1/videocut/projects/{projectId}/settings",
  "POST /api/v1/videocut/projects/{projectId}/song/import",
  "GET /api/v1/videocut/projects/{projectId}/song/audio",
  "POST /api/v1/videocut/projects/{projectId}/heartbeat",
  "POST /api/v1/videocut/projects/{projectId}/generate",
  "POST /api/v1/videocut/projects/{projectId}/resume",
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
        const { project, created } = fake.create(body.requestKey, body.files);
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
    http.post("/api/v1/videocut/projects/{projectId}/files", ({ params, request, response }) =>
      answer(async () => response(200).json(fake.addFiles(params.projectId, (await request.json()).files))),
    ),
    http.delete("/api/v1/videocut/projects/{projectId}/files/{fileId}", ({ params, response }) =>
      answer(() => {
        const project = fake.removeFile(params.projectId, params.fileId);
        return project ? response(200).json(project) : response(204).empty();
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
        return response(200).json(
          fake.chooseSong(params.projectId, { source: "imported", id: `song:${name}`, title: name }),
        );
      }),
    ),
    http.get("/api/v1/videocut/projects/{projectId}/song/audio", ({ params }) =>
      answer(() => {
        fake.songAudio(params.projectId);
        return binary("audio/mpeg");
      }),
    ),
    http.post("/api/v1/videocut/projects/{projectId}/heartbeat", ({ params, response }) =>
      answer(() => {
        fake.heartbeat(params.projectId);
        return response(204).empty();
      }),
    ),
    http.post("/api/v1/videocut/projects/{projectId}/generate", ({ params, request, response }) =>
      answer(async () => response(200).json(fake.generate(params.projectId, (await request.json()).requestKey))),
    ),
    http.post("/api/v1/videocut/projects/{projectId}/resume", ({ params, response }) =>
      answer(() => response(200).json(fake.resume(params.projectId))),
    ),
    http.post("/api/v1/videocut/projects/{projectId}/retry", ({ params, response }) =>
      answer(() => response(200).json(fake.retry(params.projectId))),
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
        fake.media(params.projectId, params.assetId);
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
    http.get("/api/v1/videocut/projects/{projectId}/slots/{slot}/candidates", ({ params, response }) =>
      answer(() => response(200).json(fake.candidates(params.projectId, Number(params.slot)))),
    ),
    http.get("/api/v1/videocut/assistant", ({ response }) => response(200).json({ search: true })),
    http.post("/api/v1/videocut/projects/{projectId}/assistant", ({ params, request, response }) =>
      answer(async () => {
        const body = await request.json();
        return response(200).json(fake.ask(params.projectId, body.text, body.slot));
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
