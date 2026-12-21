// A window that tells of its own uploads as they finish, as 相册 says where
// photos were saved and what became of Live Photos, claims their batches
// here, so the desktop's transfer toast does not tell of the same files a
// second time. The claim ends when that window closes: a batch finishing
// after it is announced on the desktop again.
const claimed = new Set<string>();

// claimBatch claims a batch for the window running it and returns the release.
export function claimBatch(batch: string): () => void {
  claimed.add(batch);
  return () => claimed.delete(batch);
}

export const announcedElsewhere = (batch: string) => claimed.has(batch);
