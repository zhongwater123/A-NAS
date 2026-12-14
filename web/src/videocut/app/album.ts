// The photo library's part of Venus's upload (#780, venusUpload.ts): the
// member's personal library is asked which files it has already, by name,
// size and modification time, and the others go to it through the desktop's
// transfer queue (tus, resumable) as one batch, each answered with the video it became.
import { listPhotoLibraries, matchPhotoAssets, photoDestination, waitForPhotoUpload } from "../../photos/api";
import { type Hold, type LocalUpload, transferStore } from "../../transfers/store";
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

// Two projects may use the same File object, or withdraw it while the photo
// library is being resolved. Keep each scope's queue entries independent.
type Entry = { key?: string; withdrawn?: boolean };
const scopes = new Map<string | undefined, Map<File, Entry>>();
const pausedForVenus = new Set<string>();
const lookup = (file: File, scope?: string) => scopes.get(scope)?.get(file);
const forget = (file: File, scope: string | undefined, entry: Entry) => {
  const entries = scopes.get(scope);
  if (entries?.get(file) !== entry) return;
  entries.delete(file);
  if (!entries.size) scopes.delete(scope);
};

function withdraw(files: File[], scope: string | undefined, remove: (key: string) => void) {
  for (const file of files) {
    const entry = lookup(file, scope);
    if (!entry) continue;
    entry.withdrawn = true;
    forget(file, scope, entry);
    if (entry.key) {
      pausedForVenus.delete(entry.key);
      remove(entry.key);
    }
  }
}

/** Why the queue does not send files Venus gave it: a hold it waits out, or the member paused one. */
export type UploadHold = Hold | "paused";

/** What holds the uploads of files back now; undefined while they move. */
export function heldUpload(files: readonly File[], scope?: string): UploadHold | undefined {
  const wanted = new Set(files);
  for (const upload of transferStore.getSnapshot().uploads) {
    if (!wanted.has(upload.file) || lookup(upload.file, scope)?.key !== upload.key) continue;
    if (upload.phase === "paused") {
      if (!pausedForVenus.has(upload.key)) return "paused";
      if (!navigator.onLine) return "offline";
    }
    if (upload.phase === "waiting" && upload.hold) return upload.hold;
  }
  return undefined;
}

// Keep acknowledged bytes when a preceding transfer completes or leaves the
// queue. Count each queue entry once, including a tus offset recovered by HEAD.
export function watchConfirmedUploadBytes(
  scope: string,
  queue: {
    getSnapshot(): { uploads: readonly LocalUpload[] };
    subscribe: (listener: () => void) => () => void;
  } = transferStore,
) {
  const offsets = new Map<string, number>();
  let total = 0;
  const collect = () => {
    const uploads = queue.getSnapshot().uploads;
    const last = uploads.findLastIndex((upload) => upload.target.destination?.resumeKey === scope);
    for (let index = 0; index <= last; index += 1) {
      const upload = uploads[index];
      const before = offsets.get(upload.key);
      if (before === undefined && upload.phase === "completed") continue;
      const confirmed = upload.confirmed ?? 0;
      if (confirmed > (before ?? 0)) total += confirmed - (before ?? 0);
      offsets.set(upload.key, Math.max(confirmed, before ?? 0));
    }
  };
  const stop = queue.subscribe(collect);
  collect();
  return { total: () => total, stop };
}

export const photoAlbum: Album = {
  watchSent: watchConfirmedUploadBytes,
  async known(files) {
    if (files.length === 0) return [];
    const matches = await matchPhotoAssets(
      await personalLibrary(),
      files.map((file) => ({ name: file.name, size: file.size, lastModified: file.lastModified })),
    );
    return files.map((_, i) => matches[i]?.assetId);
  },
  upload(files, scope) {
    const id = scope?.resumeKey;
    const scoped = scopes.get(id) ?? new Map<File, Entry>();
    scopes.set(id, scoped);
    const entries = files.map((file): Entry => {
      const entry = {};
      scoped.set(file, entry);
      return entry;
    });
    const queued = (async () => {
      const libraryId = await personalLibrary();
      // Canceled while the library was being asked for: not queued at all.
      const wanted = files.filter((_, i) => !entries[i].withdrawn);
      if (wanted.length === 0) return;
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
          destination: {
            ...photoDestination(libraryId, { reuse: true, venusProject: id }),
            ...scope,
            retainResumeUntilProcessed: true,
          },
        },
      );
      const keys = new Map(
        transferStore
          .getSnapshot()
          .uploads.filter((upload) => upload.batch === batch)
          .map((upload) => [upload.file, upload.key]),
      );
      files.forEach((file, i) => {
        if (!entries[i].withdrawn) entries[i].key = keys.get(file);
      });
    })();
    return files.map(async (file, i) => {
      const entry = entries[i];
      try {
        await queued;
        const sent = entry.key ? await transferStore.settled(entry.key) : undefined;
        // Canceled, failed or gone from the queue: trying again would only queue it again.
        if (sent?.phase !== "completed" || !sent.transferId)
          throw new UploadStopped(
            sent?.phase === "canceled" || entry.withdrawn ? messages.uploadCanceled : messages.uploadFailed,
          );
        const status = await waitForPhotoUpload(sent.transferId);
        // A terminal album result no longer needs the bytes' resumable URL.
        void sent.forgetResume?.().catch(() => undefined);
        if (status.state !== "done" || !status.assetId)
          throw new UploadStopped(status.error?.message || messages.uploadFailed);
        return status.assetId;
      } finally {
        if (entry.key) pausedForVenus.delete(entry.key);
        forget(file, id, entry);
      }
    });
  },
  cancel(files, scope) {
    withdraw(files, scope, (key) => transferStore.cancel(key));
  },
  detach(files, scope) {
    withdraw(files, scope, (key) => transferStore.detach(key));
  },
  pause(files, scope) {
    for (const file of files) {
      const key = lookup(file, scope)?.key;
      const phase = transferStore.getSnapshot().uploads.find((upload) => upload.key === key)?.phase;
      if (key && (phase === "queued" || phase === "running" || phase === "waiting")) {
        pausedForVenus.add(key);
        transferStore.pause(key);
      }
    }
  },
  resume(files, scope) {
    for (const file of files) {
      const key = lookup(file, scope)?.key;
      if (key && pausedForVenus.delete(key)) transferStore.resume(key);
    }
    transferStore.reconsiderQueue();
  },
};
