// The photo library's part of Venus's upload (#780, venusUpload.ts): the
// member's personal library is asked which files it has already, by name,
// size and modification time, and the others go to it through the desktop's
// transfer queue (tus, resumable) as one batch, each answered with the video it became.
import { listPhotoLibraries, matchPhotoAssets, photoDestination, waitForPhotoUpload } from "../../photos/api";
import { type Hold, transferStore } from "../../transfers/store";
import { messages } from "../ui/messages";
import { type Album, UploadStopped } from "./venusUpload";

// The member's own library, the private one not viewed for someone else.
// It is asked each time rather than kept: a tab signed in again may be
// another member's, and one request per file next to its upload costs
// nothing.
async function personalLibrary() {
  const own = (await listPhotoLibraries()).find((library) => library.kind === "private" && !library.viewing);
  if (!own) throw new UploadStopped(messages.noLibrary);
  return own.id;
}

// The transfer queue's upload of each file Venus queued, until it settles;
// and the files canceled before the queue had them, which it is not given.
const queuedUploads = new Map<File, string>();
const withdrawn = new WeakSet<File>();
const pausedForVenus = new Set<string>();

/** Why the queue does not send files Venus gave it: a hold it waits out, or the member paused one. */
export type UploadHold = Hold | "paused";

/** What holds the uploads of files back now; undefined while they move. */
export function heldUpload(files: readonly File[]): UploadHold | undefined {
  const wanted = new Set(files);
  for (const upload of transferStore.getSnapshot().uploads) {
    if (!wanted.has(upload.file) || queuedUploads.get(upload.file) !== upload.key) continue;
    if (upload.phase === "paused") {
      if (!pausedForVenus.has(upload.key)) return "paused";
      if (!navigator.onLine) return "offline";
    }
    if (upload.phase === "waiting" && upload.hold) return upload.hold;
  }
  return undefined;
}

export const photoAlbum: Album = {
  async known(files) {
    if (files.length === 0) return [];
    const matches = await matchPhotoAssets(
      await personalLibrary(),
      files.map((file) => ({ name: file.name, size: file.size, lastModified: file.lastModified })),
    );
    return files.map((_, i) => matches[i]?.assetId);
  },
  upload(files, scope) {
    for (const file of files) withdrawn.delete(file);
    const queued = (async () => {
      const libraryId = await personalLibrary();
      // Canceled while the library was being asked for: not queued at all.
      const wanted = files.filter((file) => !withdrawn.has(file));
      if (wanted.length === 0) return [];
      // One batch for the project's files; reuse: the same bytes already in
      // the library are that video.
      const batch = transferStore.enqueue(
        wanted.map((file) => ({ file })),
        {
          spaceId: "",
          spaceKind: "private",
          folders: [],
          parentId: "",
          label: messages.uploadLabel,
          destination: { ...photoDestination(libraryId, { reuse: true }), ...scope },
        },
      );
      const uploads = transferStore.getSnapshot().uploads.filter((upload) => upload.batch === batch);
      for (const upload of uploads) queuedUploads.set(upload.file, upload.key);
      return uploads;
    })();
    return files.map(async (file) => {
      const key = (await queued).find((upload) => upload.file === file)?.key;
      const sent = key ? await transferStore.settled(key) : undefined;
      if (key) pausedForVenus.delete(key);
      if (key && queuedUploads.get(file) === key) queuedUploads.delete(file);
      // Canceled, failed or gone from the queue: trying again would only queue it again.
      if (sent?.phase !== "completed" || !sent.transferId)
        throw new UploadStopped(
          sent?.phase === "canceled" || withdrawn.has(file) ? messages.uploadCanceled : messages.uploadFailed,
        );
      const status = await waitForPhotoUpload(sent.transferId);
      if (status.state !== "done" || !status.assetId)
        throw new UploadStopped(status.error?.message || messages.uploadFailed);
      return status.assetId;
    });
  },
  cancel(files) {
    for (const file of files) {
      withdrawn.add(file);
      const key = queuedUploads.get(file);
      queuedUploads.delete(file);
      // One already sent stays: the library is adding it.
      if (key) transferStore.cancel(key);
    }
  },
  pause(files) {
    for (const file of files) {
      const key = queuedUploads.get(file);
      const phase = transferStore.getSnapshot().uploads.find((upload) => upload.key === key)?.phase;
      if (key && (phase === "queued" || phase === "running" || phase === "waiting")) {
        pausedForVenus.add(key);
        transferStore.pause(key);
      }
    }
  },
  resume(files) {
    for (const file of files) {
      const key = queuedUploads.get(file);
      if (key && pausedForVenus.delete(key)) transferStore.resume(key);
    }
    transferStore.reconsiderQueue();
  },
};
