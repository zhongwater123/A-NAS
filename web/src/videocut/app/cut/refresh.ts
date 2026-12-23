// 刷新 (M6-5): the whole work read again, as the server has it.
import { useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";

import { trackShot } from "../../model/track";
import { keys } from "../../model/works";
import { useAnnounce } from "../shell/announce";
import { noHistory, useCutStore } from "./cutStore";

/**
 * 刷新 (M6-5): reads the whole work again, as the server has it: the
 * project, its timeline, its song, the slots' candidates and its videos, and the
 * preview loads every picture anew and stops (the player reads reloads).
 * Not the page loaded again: what was saved stays, and so do the selection
 * and the inspector's tab. Nothing is left to undo or redo. Once the
 * timeline is read it says 已刷新; a timeline that could not be read says
 * nothing more (the network line stays). The top bar's 刷新 button and the
 * 重试 of 网络中断 (PRD A.2) both call it.
 */
export function useRefresh(workId: string) {
  const client = useQueryClient();
  const store = useCutStore();
  const announce = useAnnounce();
  const refresh = useCallback(async () => {
    const { reloads } = store.get();
    store.set({ history: noHistory, reloads: reloads + 1 });
    await Promise.all([
      client.invalidateQueries({ queryKey: keys.work(workId), exact: true }),
      client.invalidateQueries({ queryKey: keys.timeline(workId), exact: true }),
      client.invalidateQueries({ queryKey: keys.song(workId), exact: true }),
      client.invalidateQueries({ queryKey: keys.allCandidates(workId) }),
      // 已导入素材 (M7-4) and each video's proxy state.
      client.invalidateQueries({ queryKey: keys.imported(workId) }),
    ]);
    // Done once the timeline is read again: only then is it said, and kept (app/cut/track.ts).
    if (client.getQueryState(keys.timeline(workId))?.status !== "success") return;
    announce({ kind: "refreshed" });
    trackShot(workId, "refresh");
  }, [client, store, announce, workId]);
  return { refresh: () => void refresh() };
}
