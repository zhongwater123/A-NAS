// The prepare page's settings (M4): the song, aspect, length and style, saved as
// they change, and the last song of the catalog each project had ready
// (model/lastSong.ts).
import { useCallback } from "react";

import type { SettingsChange } from "../../api/client";
import { changeSettings, sendSong, settingsScope, songScope } from "../../model/prepare";
import { useSay, useWorkMutation } from "../shell/say";

export { lastSongOf, rememberSong } from "../../model/lastSong";

/**
 * The song, aspect, length and style (M4), saved as they change: set answers
 * whether the server took it, and says a refusal here. importSong sends a
 * song file of the browser as the project's song.
 */
export function useSettings(workId: string) {
  const say = useSay();
  const mutation = useWorkMutation((change: SettingsChange) => changeSettings(workId, change), settingsScope(workId));
  const chosen = useWorkMutation((change: SettingsChange) => changeSettings(workId, change), songScope(workId));
  const imported = useWorkMutation((file: File) => sendSong(workId, file), songScope(workId));
  const { mutateAsync: change } = mutation;
  const { mutateAsync: choose } = chosen;
  const { mutateAsync: send } = imported;
  // Whether the server took it. The same functions while the page is: an
  // effect may name them.
  const said = useCallback((run: Promise<unknown>) => say(run.then(() => true)).then(Boolean), [say]);
  // A song of the catalog queues with the songs imported.
  const set = useCallback(
    (to: SettingsChange) => said(to.builtinSong === undefined ? change(to) : choose(to)),
    [said, change, choose],
  );
  const importOne = useCallback((file: File) => said(send(file)), [said, send]);
  return { set, importSong: importOne, saving: mutation.isPending || chosen.isPending || imported.isPending };
}
