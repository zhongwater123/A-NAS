import type { Project } from "../api/client";

// shotAt orders files by when they were shot, those without a time last;
// takenAt keeps each file's own offset, so strings do not compare.
export const shotAt = (file: Project["files"][number]) => {
  const at = Date.parse(file.takenAt ?? "");
  return Number.isNaN(at) ? Number.POSITIVE_INFINITY : at;
};

// As in venusCoverFile: the earliest selected import, undated files last,
// and list position breaks ties. An unread file can still be the first.
export function draftCoverFile(files: Project["files"]) {
  let first: Project["files"][number] | undefined;
  let earliest = Number.POSITIVE_INFINITY;
  for (const file of files) {
    if (!file.selected || file.readFailed) continue;
    const taken = shotAt(file);
    if (!first || taken < earliest) {
      first = file;
      earliest = taken;
    }
  }
  return first;
}
