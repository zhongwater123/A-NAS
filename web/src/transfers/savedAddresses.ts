// Saved tus addresses of the uploads a destination may resume after reload
// (UploadDestination.resumeKey). The queue loads this module with the first
// such upload: most visits never need it, and it stays out of the first load.
import type { Upload } from "tus-js-client";

import type { UploadDestination } from "./store";

type SavedUpload = Awaited<ReturnType<Upload["findPreviousUploads"]>>[number];
type UrlStorage = NonNullable<Upload["options"]["urlStorage"]>;

// SavedAddresses keeps the tus addresses of a destination's uploads that a
// later page may resume, in tus-js-client's URL storage under the task's
// fingerprint. The queue, not tus-js-client, writes and drops them, by these
// rules:
// - One entry per upload. It is written once the destination has confirmed
//   the upload, by creating it or answering its HEAD, unless the upload has
//   one already: resuming after a pause or a reload adds none.
// - Every entry of an upload is dropped when the upload is done with or known
//   gone: sent (with retainResumeUntilProcessed, once the app calls
//   forgetResume), refused without a redo, canceled (its termination may still
//   be on its way), or answered 404 or 410. Any other answer to its HEAD, as
//   401, 403 or 429, keeps it: the upload may well still be there.
// - A lookup tries the newest entry first and skips uploads another task of
//   the queue holds. When the upload a task resumed from a saved entry turns
//   out gone, even after a pause, the task looks up again and tries the next.
// Every step runs in turn with the others of the page (inTurn), so a lookup
// sees what a refusal or a cancel dropped just before.
export class SavedAddresses {
  constructor(
    private readonly storage: UrlStorage,
    private readonly fingerprint: string,
    private readonly destination: UploadDestination,
    private readonly size: number,
  ) {}

  // lookUp offers take the saved uploads, newest first, until it takes one.
  lookUp(take: (id: string, entry: SavedUpload) => boolean) {
    return inTurn(async () => {
      for (const { id, entry } of await this.newest()) if (take(id, entry)) return;
    });
  }

  keep(id: string, address: string) {
    return inTurn(async () => {
      if ((await this.newest()).some((saved) => saved.id === id)) return;
      // What tus-js-client itself would save; the storage adds the key.
      const entry = {
        size: this.size,
        metadata: this.destination.metadata,
        creationTime: new Date().toString(),
        uploadUrl: address,
      };
      await this.storage.addUpload(this.fingerprint, entry as SavedUpload);
    });
  }

  forget(id: string) {
    return inTurn(async () => {
      for (const saved of await this.newest())
        if (saved.id === id && saved.entry.urlStorageKey) await this.storage.removeUpload(saved.entry.urlStorageKey);
    });
  }

  private async newest() {
    return (await this.storage.findUploadsByFingerprint(this.fingerprint))
      .flatMap((entry) => {
        const id = savedUploadID(this.destination.endpoint, entry.uploadUrl);
        return id ? [{ id, entry, at: Date.parse(entry.creationTime) || 0 }] : [];
      })
      .sort((left, right) => right.at - left.at);
  }
}

// savedUploadID is the upload a saved address names at this destination, for
// an address of this page's origin directly below the endpoint.
const savedUploadID = (endpoint: string, address: string | null) => {
  if (!address) return undefined;
  try {
    const url = new URL(address, window.location.origin);
    const base = `${endpoint}/`;
    if (url.origin !== window.location.origin || !url.pathname.startsWith(base) || url.search || url.hash)
      return undefined;
    const id = decodeURIComponent(url.pathname.slice(base.length));
    return id && !/[\\/]/.test(id) && id !== "." && id !== ".." ? id : undefined;
  } catch {
    return undefined;
  }
};

// inTurn runs the steps on saved addresses one after another. A step that
// fails, as storage that refuses a write, leaves the upload to go on without.
let addressSteps: Promise<void> = Promise.resolve();
function inTurn(step: () => Promise<void>): Promise<void> {
  const run = addressSteps.then(step).catch(() => undefined);
  addressSteps = run;
  return run;
}
