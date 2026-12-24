import type { Project } from "../api/client";
import { localImport, projectFileKey } from "./localImport";

// The nine stills supplied with the v1.12 prototype, packaged as real videos.
// Stable identities let the same tab and a reopened draft use the same bytes.
const clips = Array.from({ length: 9 }, (_, i) => ({
  name: "venus-mountain-" + (i + 1) + ".mp4",
  lastModified: Date.UTC(2026, 10, 14 + Math.floor(i / 3), 8, i),
  url: "/assets/venus/trip-" + (i + 1) + ".mp4",
}));

// Keep sample labels stable when a filter or selection changes the grid order.
export function exampleNumber(file: Project["files"][number]): number | undefined {
  if (file.nasAssetId) return undefined;
  const index = clips.findIndex((clip) => file.name === clip.name && Date.parse(file.modifiedAt) === clip.lastModified);
  return index < 0 ? undefined : index + 1;
}

async function load(clip: (typeof clips)[number], signal?: AbortSignal) {
  const response = await fetch(clip.url, { signal });
  if (!response.ok) throw new Error("Sample unavailable");
  const blob = await response.blob();
  if (!blob.size || blob.type.startsWith("text/")) throw new Error("Invalid sample");
  return new File([blob], clip.name, { type: "video/mp4", lastModified: clip.lastModified });
}
export function sampleFiles(signal: AbortSignal) {
  return Promise.all(clips.map((c) => load(c, signal)));
}
export async function restoreExample(project: Project, signal: AbortSignal) {
  const known = new Set(
    localImport
      .getSnapshot()
      .entries.filter((e) => e.projectId === project.id)
      .map((e) => e.key),
  );
  const missing = clips.filter((c) =>
    project.files.some(
      (f) =>
        !f.nasAssetId &&
        !f.assetId &&
        !known.has(projectFileKey(f)) &&
        f.name === c.name &&
        Date.parse(f.modifiedAt) === c.lastModified,
    ),
  );
  if (!missing.length) return;
  const files = await Promise.all(missing.map((c) => load(c, signal)));
  if (!signal.aborted) localImport.rechoose(project, files);
}
