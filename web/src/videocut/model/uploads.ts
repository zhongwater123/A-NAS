// The desktop's Venus upload as the window watches it (#780, 桌面级): the
// upload itself (model/venusUpload.ts) and the transfer queue its files go
// through (src/transfers/store.ts). app/ subscribes with
// useSyncExternalStore; nothing here is React.
import { transferStore } from "../../transfers/store";
import type { Project } from "../api/client";
import { heldUpload, type UploadHold } from "./album";
import { keyOf, projectFileKey } from "./localImport";
import { type UploadFailure, venusUpload } from "./venusUpload";

/** Both stores an upload's progress and stall are read from. */
export function subscribeUploads(listener: () => void) {
  const fromVenus = venusUpload.subscribe(listener);
  const fromQueue = transferStore.subscribe(listener);
  return () => {
    fromVenus();
    fromQueue();
  };
}

/**
 * Whether this tab uploads a project's files and goes on by itself: not
 * stopped on a failure the member must mend. Read from venusUpload alone.
 */
export function uploadingHere(workId: string): boolean {
  const here = venusUpload.getSnapshot()[workId];
  return Boolean(here && !here.stopped && !here.stalled);
}

/** Why an upload does not move: what holds it, or the failure it keeps trying again after. */
export type UploadStall = { held: UploadHold } | { failure: UploadFailure };

// The last stall read of each project, kept so that a subscriber sees the
// same object while it has not changed.
const lastStalls = new Map<string, UploadStall>();
const same = (a: UploadStall, b: UploadStall) =>
  "held" in a ? "held" in b && a.held === b.held : "failure" in b && a.failure === b.failure;

/**
 * Why this tab's upload of a project does not move: the transfer queue holds
 * it (a full or missing volume, no network, an ended session), the member
 * paused it, or the library or project keeps failing and it tries again.
 * Undefined while it moves, or once it stopped on a failure the member mends
 * from the prepare page (#719 review). It goes on reporting meanwhile: the
 * server leaves it uploading.
 */
export function uploadStall(workId: string): UploadStall | undefined {
  const state = venusUpload.getSnapshot()[workId];
  const held = state && !state.stopped ? heldUpload(venusUpload.left(workId), workId) : undefined;
  const stall: UploadStall | undefined = held
    ? { held }
    : state && !state.stopped && state.failure
      ? { failure: state.failure }
      : undefined;
  const last = lastStalls.get(workId);
  if (!stall) {
    lastStalls.delete(workId);
    return undefined;
  }
  if (last && same(last, stall)) return last;
  lastStalls.set(workId, stall);
  return stall;
}

/** The transfer queue's uploads, the same object until one changes: what uploadEstimate reads. */
export const queuedUploads = () => transferStore.getSnapshot().uploads;
export const subscribeQueue = (listener: () => void) => transferStore.subscribe(listener);

/** How much of a project's upload is done, and about how many seconds are left while it moves. */
export function uploadEstimate(work: Project, uploads: ReturnType<typeof queuedUploads>) {
  // Ignore earlier attempts, other transfers, and anything already counted by the service.
  const active = new Map(
    uploads
      .filter((u) => u.target.destination?.resumeKey === work.id && u.phase !== "canceled")
      .map((u) => [keyOf(u.file, u.file.lastModified), u]),
  );
  let total = 0;
  let done = 0;
  let speed = 0;
  for (const file of work.files) {
    if (!file.selected || file.readFailed || file.nasAssetId) continue;
    total += file.size;
    if (file.upload === "done") {
      done += file.size;
      continue;
    }
    const task = active.get(projectFileKey(file));
    if (!task) continue;
    done += Math.min(file.size, task.transferred);
    if (task.phase === "running") speed += task.speed;
  }
  return {
    percent: total ? Math.floor((done * 100) / total) : undefined,
    seconds: speed > 0 && total > done ? (total - done) / speed : undefined,
  };
}
