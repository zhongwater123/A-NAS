import type { Project } from "../api/client";

// shotAt orders files by when they were shot, those without a time last;
// takenAt keeps each file's own offset, so strings do not compare.
export const shotAt = (file: Project["files"][number]) => {
  const at = Date.parse(file.takenAt ?? "");
  return Number.isNaN(at) ? Number.POSITIVE_INFINITY : at;
};

// As in venusCoverFile, the first ready import supplies the cover.
export function draftCoverFile(files: Project["files"]) {
  return files.find((file) => file.read && !file.readFailed);
}
