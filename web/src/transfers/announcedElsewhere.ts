import { useSyncExternalStore } from "react";

// A window that tells of its own uploads once they are in, as 相册 says where
// photos were saved and what became of Live Photos, claims their batches
// here, so the desktop's transfer toast does not tell of the same files a
// second time. The bytes arrive before the window knows what became of them,
// so the toast waits while the claim does: it leaves the batch out once the
// window told of it, and tells of it itself if the window closed first. A
// failure is the toast's to tell either way.
export type Claim = "waiting" | "told";

const claims = new Map<string, Claim>();
const listeners = new Set<() => void>();
let version = 0;
const changed = () => {
  version += 1;
  for (const listener of listeners) listener();
};

// claimBatch claims a batch for the window running it. told says the window
// announced it; release, as the window closes, hands back a batch it has
// not told of yet.
export function claimBatch(batch: string): { told: () => void; release: () => void } {
  claims.set(batch, "waiting");
  changed();
  return {
    told: () => {
      if (claims.get(batch) !== "waiting") return;
      claims.set(batch, "told");
      changed();
    },
    release: () => {
      if (claims.get(batch) !== "waiting") return;
      claims.delete(batch);
      changed();
    },
  };
}

// Once a batch leaves transfer history there is no notice left to suppress.
export function forgetClaims(batches: readonly { id: string }[]) {
  let removed = false;
  for (const batch of batches) {
    if (claims.delete(batch.id)) removed = true;
  }
  if (removed) changed();
}

export const claimOf = (batch: string): Claim | undefined => claims.get(batch);

// useClaims changes whenever a claim does, for the toast to look again.
export function useClaims(): number {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => version,
  );
}
