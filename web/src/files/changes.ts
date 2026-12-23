// What one window does to files that another window lists: 文件管理 and
// 备份中心 put items in the recycle bin, 回收站 and 备份中心 put files back
// into a space. The calls that do it say so here once they succeed
// (files/api.ts, trash/api.ts, backup/api.ts), so a window left open behind
// them does not go on showing what it read before.
const changes = new EventTarget();

function listen(name: string, listener: (event: Event) => void) {
  changes.addEventListener(name, listener);
  return () => changes.removeEventListener(name, listener);
}

export const announceTrashed = () => void changes.dispatchEvent(new Event("trashed"));
// onTrashed hears that the recycle bin took an item in.
export const onTrashed = (listener: () => void) => listen("trashed", listener);

export const announceRestored = (spaceId: string) =>
  void changes.dispatchEvent(new CustomEvent("restored", { detail: spaceId }));
// onRestored hears the space a file or folder was put back into.
export const onRestored = (listener: (spaceId: string) => void) =>
  listen("restored", (event) => listener((event as CustomEvent<string>).detail));
