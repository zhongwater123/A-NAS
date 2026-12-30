// The VideoCut API (api/paths/videocut.yaml), called only from app/. Until
// VideoCut serves an operation it answers 501, and tests and the preview
// answer it from ../mocks.
import { APIError, call, client, rawBody } from "../../api/client";
import { requestKey } from "../../api/requestKey";
import type { components, operations } from "../../api.generated";

type Schemas = components["schemas"];
export type VideoCutNotice = Schemas["VideoCutNotice"];
export type Project = Schemas["VideoCutProject"];
export type ProjectSummary = Schemas["VideoCutProjectSummary"];
export type LocalFile = Schemas["VideoCutLocalFile"];
export type ResumeFiles = Schemas["VideoCutResumeFiles"];
export type Timeline = Schemas["VideoCutTimeline"];
export type Shot = Schemas["VideoCutShot"];
export type Edit = Schemas["VideoCutEdit"];
export type SongStructure = Schemas["VideoCutSongStructure"];
export type Candidates = Schemas["VideoCutCandidates"];
export type Tags = Schemas["VideoCutTags"];
export type ProjectAsset = Schemas["VideoCutProjectAsset"];
export type AssistantReply = Schemas["VideoCutAssistantReply"];
export type AssistantRating = Schemas["VideoCutAssistantRating"];
export type Catalog = Schemas["VideoCutCatalog"];
export type PageEvent = Schemas["VideoCutEvent"];

const project = (projectId: string) => ({ params: { path: { projectId } } });

// isGone is whether an answer says the project is gone: only the server's
// not_found does; a failed request may succeed the next time. Of a request
// naming a file, it may mean only the file is gone.
export const isGone = (error: unknown) => error instanceof APIError && error.code === "not_found";

// isPastImport is whether an answer says the project's list takes no more
// changes: it was generated (project_state), so asking again gets the same.
export const isPastImport = (error: unknown) => error instanceof APIError && error.code === "project_state";

// isTooManyFiles is whether an answer says the project's list is full.
export const isTooManyFiles = (error: unknown) => error instanceof APIError && error.code === "too_many_files";

// isLasting is whether asking again would be refused the same way: a refusal
// (4xx) but an ended session, a timeout or too many requests. A network
// error or the server's own failure may not come again.
export const isLasting = (error: unknown) =>
  error instanceof APIError && error.status >= 400 && error.status < 500 && ![401, 408, 429].includes(error.status);

export const isUploadBusy = (error: unknown) => error instanceof APIError && error.code === "upload_busy";

// isTooManyProjects is whether an answer says the member keeps as many
// projects as allowed: one being deleted may free a slot.
export const isTooManyProjects = (error: unknown) => error instanceof APIError && error.code === "too_many_projects";

export async function listNotices(signal?: AbortSignal): Promise<VideoCutNotice[]> {
  return (await call(client.GET("/api/v1/videocut/notices", { signal }))).items;
}

export const getCatalog = (signal?: AbortSignal) => call(client.GET("/api/v1/videocut/catalog", { signal }));

export async function listProjects(signal?: AbortSignal): Promise<ProjectSummary[]> {
  return (await call(client.GET("/api/v1/videocut/projects", { signal }))).items;
}

export const getProject = (projectId: string, signal?: AbortSignal) =>
  call(
    client.GET("/api/v1/videocut/projects/{projectId}", {
      ...project(projectId),
      signal: signal && AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    }),
  );

// A folder's name the server does not take as a project's (a line break or a
// slash, which other systems allow): the import goes on without it.
const usableName = (name?: string) => !!name?.trim() && !/[/\\\r\n\0]/.test(name);

export const createProject = (files: LocalFile[], importDraftId?: string, key = requestKey(), folderName?: string) =>
  call(
    client.POST("/api/v1/videocut/projects", {
      body: {
        requestKey: key,
        files,
        importDraftId,
        ...(usableName(folderName) ? { folderName } : {}),
        // The day of a NAS video, whose time comes in UTC, is the member's.
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      },
    }),
  );

export const addFiles = (projectId: string, files: LocalFile[]) =>
  call(client.POST("/api/v1/videocut/projects/{projectId}/files", { ...project(projectId), body: { files } }));

/** 取消导入: takes fileIds out of the list; undefined when they were its last and the project is deleted. */
export const cancelImport = (projectId: string, fileIds: string[]): Promise<Project | undefined> =>
  call(
    client.POST("/api/v1/videocut/projects/{projectId}/cancel-import", {
      ...project(projectId),
      body: { fileIds },
      signal: AbortSignal.timeout(15000),
    }),
  );

/** 跳过; undefined when it was the last file and the project is deleted. */
export const removeFile = (projectId: string, fileId: string, ignoreAllFailed = false): Promise<Project | undefined> =>
  call(
    client.DELETE("/api/v1/videocut/projects/{projectId}/files/{fileId}", {
      params: { path: { projectId, fileId }, query: ignoreAllFailed ? { ignoreAllFailed } : undefined },
    }),
  );

export const putFileThumbnail = (projectId: string, fileId: string, jpeg: Blob, signal: AbortSignal) =>
  call(
    client.PUT("/api/v1/videocut/projects/{projectId}/files/{fileId}/thumbnail", {
      params: { path: { projectId, fileId } },
      ...rawBody(jpeg),
      headers: { "Content-Type": "image/jpeg" },
      signal,
    }),
  );

export const fileThumbnailURL = (projectId: string, fileId: string) =>
  `/api/v1/videocut/projects/${encodeURIComponent(projectId)}/files/${encodeURIComponent(fileId)}/thumbnail`;

export const deleteProject = (projectId: string) =>
  call(client.DELETE("/api/v1/videocut/projects/{projectId}", project(projectId)));

// The bodies of PATCH .../selection and .../settings, as the contract has them.
export type SelectionChange =
  operations["updateVideoCutSelection"]["requestBody"]["content"]["application/json"]["files"][number];
export type SettingsChange = operations["updateVideoCutSettings"]["requestBody"]["content"]["application/json"];

export const updateSelection = (projectId: string, files: SelectionChange[]) =>
  call(client.PATCH("/api/v1/videocut/projects/{projectId}/selection", { ...project(projectId), body: { files } }));

// importSong sends a song file from the browser as the project's song (M4-1 导入).
export const importSong = (projectId: string, file: File) =>
  call(
    client.POST("/api/v1/videocut/projects/{projectId}/song/import", {
      params: { path: { projectId }, query: { name: file.name } },
      ...rawBody(file),
      headers: { "Content-Type": "application/octet-stream" },
    }),
  );

// songAudioURL is a catalog song, to listen to (试听) with Range.
export const songAudioURL = (songId: string) => `/api/v1/videocut/songs/${encodeURIComponent(songId)}/audio`;

export const updateSettings = (projectId: string, change: SettingsChange) =>
  call(client.PATCH("/api/v1/videocut/projects/{projectId}/settings", { ...project(projectId), body: change }));

export const report = (projectId: string, uploadAttempt?: number, leaving = false, sent?: number) =>
  call(
    client.POST("/api/v1/videocut/projects/{projectId}/heartbeat", {
      params: { path: { projectId }, query: { uploadAttempt, leaving: leaving || undefined } },
      body: sent === undefined ? undefined : { sent },
      keepalive: leaving,
    }),
  );

export const generate = (projectId: string, key = requestKey()) =>
  call(
    client.POST("/api/v1/videocut/projects/{projectId}/generate", {
      ...project(projectId),
      body: { requestKey: key },
    }),
  );

export const resumeUpload = (
  projectId: string,
  requestKey?: string,
  uploadAttempt?: number,
  body?: ResumeFiles,
  sent?: number,
) =>
  call(
    client.POST("/api/v1/videocut/projects/{projectId}/resume", {
      params: { path: { projectId }, query: { requestKey, uploadAttempt, sent } },
      body,
    }),
  );

// giveVideo gives the project the video uploaded from its file fileId
// (POST .../assets with fileId); key repeats the request when sent again.
export const giveVideo = (
  projectId: string,
  fileId: string,
  assetId: string,
  key: string,
  transferSource?: "album" | "tus",
) =>
  call(
    client.POST("/api/v1/videocut/projects/{projectId}/assets", {
      ...project(projectId),
      body: { requestKey: key, assetId, fileId, transferSource },
    }),
  );

// addFootage gives a project that is made a video uploaded on the film page
// (POST .../assets without fileId, M7-4): its analysis starts, and the page
// puts it in a slot once it is done.
export const addFootage = (projectId: string, assetId: string, key: string) =>
  call(
    client.POST("/api/v1/videocut/projects/{projectId}/assets", {
      ...project(projectId),
      body: { requestKey: key, assetId },
    }),
  );

export const retry = (projectId: string) =>
  call(client.POST("/api/v1/videocut/projects/{projectId}/retry", project(projectId)));

export const prepareFailed = (projectId: string) =>
  call(client.POST("/api/v1/videocut/projects/{projectId}/prepare", project(projectId)));

export const getSongStructure = (projectId: string, signal?: AbortSignal) =>
  call(client.GET("/api/v1/videocut/projects/{projectId}/song", { ...project(projectId), signal }));

export const getTimeline = (projectId: string, signal?: AbortSignal) =>
  call(client.GET("/api/v1/videocut/projects/{projectId}/timeline", { ...project(projectId), signal }));

export const editTimeline = (projectId: string, baseRevision: number, edit: Edit) =>
  call(
    client.POST("/api/v1/videocut/projects/{projectId}/timeline/edits", {
      ...project(projectId),
      body: { baseRevision, edit },
    }),
  );

export const undoTimeline = (projectId: string, baseRevision: number) =>
  call(
    client.POST("/api/v1/videocut/projects/{projectId}/timeline/undo", {
      ...project(projectId),
      body: { baseRevision },
    }),
  );

export const redoTimeline = (projectId: string, baseRevision: number) =>
  call(
    client.POST("/api/v1/videocut/projects/{projectId}/timeline/redo", {
      ...project(projectId),
      body: { baseRevision },
    }),
  );

export const listCandidates = (
  projectId: string,
  slot: number,
  signal?: AbortSignal,
  distinctAssets = false,
  tag?: string,
) =>
  call(
    client.GET("/api/v1/videocut/projects/{projectId}/slots/{slot}/candidates", {
      params: { path: { projectId, slot }, query: distinctAssets ? { distinctAssets, tag } : undefined },
      signal,
    }),
  );

export const listTags = (projectId: string, signal?: AbortSignal) =>
  call(client.GET("/api/v1/videocut/projects/{projectId}/tags", { ...project(projectId), signal }));

export async function listImported(projectId: string, signal?: AbortSignal): Promise<ProjectAsset[]> {
  return (await call(client.GET("/api/v1/videocut/projects/{projectId}/assets", { ...project(projectId), signal })))
    .items;
}

// ask sends one sentence of this opening of the film page (conversationId, the
// page's name for it): the opening's sentences are one conversation of the
// member's model (#887 12e, 决策 9).
export const ask = (
  projectId: string,
  text: string,
  slot: number | undefined,
  conversationId: string,
  signal?: AbortSignal,
  distinctAssets = false,
) =>
  call(
    client.POST("/api/v1/videocut/projects/{projectId}/assistant", {
      ...project(projectId),
      body:
        slot === undefined
          ? { text, conversationId }
          : { text, slot, conversationId, ...(distinctAssets && { distinctAssets }) },
      signal,
    }),
  );

// leaveConversation says the page left this opening of the film page, so the
// assistant's conversation of it goes. keepalive lets a closing tab send it.
export const leaveConversation = (projectId: string, conversationId: string) =>
  call(
    client.DELETE("/api/v1/videocut/projects/{projectId}/assistant/conversations/{conversationId}", {
      params: { path: { projectId, conversationId } },
      keepalive: true,
    }),
  );

// warmConversation reaches the member's model ahead for this opening of the
// film page, so that its first sentence does not wait for the model to start
// (12-08 demo: it took 10–17 s of the sentence's 20). Answered at once.
export const warmConversation = (projectId: string, conversationId: string) =>
  call(
    client.PUT("/api/v1/videocut/projects/{projectId}/assistant/conversations/{conversationId}", {
      params: { path: { projectId, conversationId } },
    }),
  );

// rateReply keeps a member's 赞 or 踩 of one of the assistant's replies (M8-7).
export const rateReply = (projectId: string, messageId: string, rating: AssistantRating) =>
  call(
    client.POST("/api/v1/videocut/projects/{projectId}/assistant/{messageId}/rating", {
      params: { path: { projectId, messageId } },
      body: rating,
    }),
  );

// reportEvents sends a batch of the film page's events (PRD 3.6); key is the
// batch's, so the same batch sent again is not kept twice. keepalive lets a
// closing tab send it.
export const reportEvents = (projectId: string, key: string, events: PageEvent[], keepalive = false) =>
  call(
    client.POST("/api/v1/videocut/projects/{projectId}/events", {
      ...project(projectId),
      body: { requestKey: key, events },
      keepalive,
    }),
  );

export const exportFilm = (projectId: string, baseRevision?: number) =>
  call(
    client.POST("/api/v1/videocut/projects/{projectId}/export", {
      ...project(projectId),
      body: { requestKey: requestKey(), ...(baseRevision === undefined ? {} : { baseRevision }) },
    }),
  );

// filmURL is where the exported film downloads from.
export const filmURL = (projectId: string, name?: string) =>
  `/api/v1/videocut/projects/${encodeURIComponent(projectId)}/film${name ? `?filename=${encodeURIComponent(name)}` : ""}`;

// frameURL is a frame of one of the project's videos, t milliseconds in.
export const frameURL = (projectId: string, assetId: string, t = 0) =>
  `/api/v1/videocut/projects/${encodeURIComponent(projectId)}/assets/${encodeURIComponent(assetId)}/frame?t=${t}`;

// ProxyQuery is what a proxy's address says besides which video it is.
// prefetch: the next shot's, loaded ahead while its proxy is not made yet;
// asked for so, the server moves only the project up its queue, and the
// shot being watched is still made first
// (docs/architecture/venus-preview-proxy.md, decision 4). retry and refresh
// only make the address new, so the browser loads it anew (重试, 刷新).
export interface ProxyQuery {
  prefetch?: boolean;
  retry?: number;
  refresh?: number;
}

// proxyURL is one of the project's videos as the film page's preview plays it, with Range.
export const proxyURL = (projectId: string, assetId: string, { prefetch, retry, refresh }: ProxyQuery = {}) => {
  const query = new URLSearchParams();
  if (prefetch) query.set("prefetch", "1");
  if (retry !== undefined) query.set("retry", String(retry));
  if (refresh !== undefined) query.set("refresh", String(refresh));
  const search = query.toString();
  return `/api/v1/videocut/projects/${encodeURIComponent(projectId)}/assets/${encodeURIComponent(assetId)}/proxy${search ? `?${search}` : ""}`;
};

// projectSongURL is the project's own song, with Range: the preview's clock.
export const projectSongURL = (projectId: string) =>
  `/api/v1/videocut/projects/${encodeURIComponent(projectId)}/song/audio`;
