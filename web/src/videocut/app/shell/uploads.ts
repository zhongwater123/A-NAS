// The desktop's Venus upload as the window sees it (model/venusUpload.ts,
// model/uploads.ts): the name its uploads have in the transfer center,
// whether this tab uploads a project's files, and why an upload does not move.
import { useEffect, useSyncExternalStore } from "react";

import { subscribeUploads, type UploadStall, uploadingHere, uploadStall } from "../../model/uploads";
import { setUploadLabel, venusUpload } from "../../model/venusUpload";

/**
 * The name Venus's uploads have in the transfer center, in the View's words:
 * the window gives it as it mounts, before any upload, which only a window
 * starts (docs/specs/videocut-web-layers.md, D1).
 */
export function useUploadLabel(label: string) {
  useEffect(() => setUploadLabel(label), [label]);
}

/**
 * Whether this tab uploads a project's files and goes on by itself
 * (venusUpload.ts): not stopped on a failure the member must mend. Its
 * interruption then stays on the film page, unsaid (lib/pages.ts).
 */
export function useUploadingHere(workId: string) {
  return useSyncExternalStore(venusUpload.subscribe, () => uploadingHere(workId));
}

export type { UploadStall };

/**
 * Why this tab's upload of a project does not move (model/uploads.ts's
 * uploadStall), while it does not. The View says it (UploadStallBanner.tsx).
 */
export function useUploadStall(workId: string): UploadStall | undefined {
  return useSyncExternalStore(subscribeUploads, () => uploadStall(workId));
}
