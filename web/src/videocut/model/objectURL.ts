// An object URL a blob's users share, revoked once none is left. Revoking
// waits a turn, so a component unmounted and mounted again at once, as
// React's StrictMode does, keeps the same live URL. app/shell/resources.ts's
// useObjectURL holds one while a page shows it (页面级).
const shared = new WeakMap<Blob, { url: string; users: number }>();

/** Holds the blob's object URL, made if none is live; it answers how to let it go. */
export function holdObjectURL(blob: Blob): () => void {
  let entry = shared.get(blob);
  if (!entry) {
    entry = { url: URL.createObjectURL(blob), users: 0 };
    shared.set(blob, entry);
  }
  const held = entry;
  held.users += 1;
  return () => {
    held.users -= 1;
    setTimeout(() => {
      if (held.users > 0 || shared.get(blob) !== held) return;
      URL.revokeObjectURL(held.url);
      shared.delete(blob);
    });
  };
}

/** The blob's live object URL, if one is held. */
export const objectURLOf = (blob: Blob): string | undefined => shared.get(blob)?.url;
