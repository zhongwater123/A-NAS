// The last song of the catalog each project had ready, kept on this device
// (M4-1): an imported song found unusable before generating goes back to it
// (这首歌识别不到节拍，换一首), also when the page that chose it was reloaded
// or its window closed and opened again meanwhile (#719 review). Kept in
// localStorage, the newest LIMIT projects; without storage, as in a private
// window, the page falls back to the catalog's default.

const KEY = "videocut-last-song";
const LIMIT = 200;

type Songs = [projectId: string, songId: string][];

function read(): Songs {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(value) ? (value as Songs) : [];
  } catch {
    return [];
  }
}

/** The last song of the catalog the project had ready here, if any. */
export function lastSongOf(projectId: string): string | undefined {
  return read().find(([id]) => id === projectId)?.[1];
}

/** Notes songId as the last song of the catalog the project had ready. */
export function rememberSong(projectId: string, songId: string) {
  const songs = read();
  if (songs.at(-1)?.[0] === projectId && songs.at(-1)?.[1] === songId) return;
  const kept = [...songs.filter(([id]) => id !== projectId), [projectId, songId] as const].slice(-LIMIT);
  try {
    localStorage.setItem(KEY, JSON.stringify(kept));
  } catch {
    // Storage is optional.
  }
}
