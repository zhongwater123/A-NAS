// Which page a project opens on, and how the film page shows it, by the
// project's state on the server (docs/specs/venus.md#作品状态机). This is the
// one place the mapping is written; pages never move themselves.
import type { VideoCutProject, VideoCutProjectFile, VideoCutProjectState } from "../../api.generated";

export type Page = "prepare" | "cut";
export type CutMode = "generating" | "failed" | "ready" | "exporting";

// Each state's view on the film page; null opens the prepare page instead.
const modes: Record<VideoCutProjectState, CutMode | null> = {
  importing: null,
  pending: null,
  upload_interrupted: null,
  uploading: "generating",
  queued: "generating",
  generating: "generating",
  // Uploading, analysis and generating all happen on the film page's
  // 生成中 view, so a failure of any of them shows there, with its retry.
  failed: "failed",
  ready: "ready",
  exporting: "exporting",
  exported: "ready",
};

// An interrupted upload this tab still has the files of and goes on with
// by itself (uploadingHere) stays on the film page, without a word: only
// one the member must mend opens the prepare page
// (docs/specs/venus.md#作品状态机, 上传中断).
export const pageOf = (state: VideoCutProjectState, uploadingHere = false): Page =>
  modes[state] || (state === "upload_interrupted" && uploadingHere) ? "cut" : "prepare";

// cutModeOf is the film page's view of a project the film page shows.
export const cutModeOf = (state: VideoCutProjectState): CutMode => modes[state] ?? "generating";

// isMaking is whether the film is still being made, or failed to be: the
// tracks come from the song and there is no timeline yet.
export const isMaking = (mode: CutMode) => mode === "generating" || mode === "failed";

// hasFilm is whether the project has a made film, exported or not.
export const hasFilm = (state: VideoCutProjectState) => modes[state] === "ready" || modes[state] === "exporting";

// The film page's status (顶栏的状态标签), which ui/messages words: only
// while the film is being made, or failed to be. None while it can be
// edited, nor while it exports: 导出中 is the export button's alone (PRD
// M9-2; the prototype's label is 生成中 only).
export const statusOf = (mode: CutMode): Exclude<CutMode, "ready" | "exporting"> | undefined =>
  mode === "generating" || mode === "failed" ? mode : undefined;

// editable is whether the project's list and settings still change: before
// generating is asked for.
export const editable = (state: VideoCutProjectState) => state === "importing" || state === "pending";

// isUnsent is whether a file's video is still to upload: selected, read and
// not given yet, as the server's arrived (venusassets.go) counts it.
export const isUnsent = (file: VideoCutProjectFile) =>
  file.selected && !file.readFailed && !file.nasAssetId && file.upload !== "done";

// waitsForUploadSlot is whether a project cannot upload now: another work
// holds the NAS's one upload slot and it still has files to send (#952 P1-1).
export const waitsForUploadSlot = (project: VideoCutProject) => !!project.uploadBlocked && project.files.some(isUnsent);
