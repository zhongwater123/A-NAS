// The made film as the film page reads it (model/timeline.ts,
// model/prepare.ts): the timeline, the song's parts and slots, a slot's
// candidates and the project's imported videos.
import { useQuery, useQueryClient } from "@tanstack/react-query";

import { songQuery } from "../../model/prepare";
import { candidatesQuery, importedQuery, tagsQuery, timelineQuery } from "../../model/timeline";
import { useCut } from "./cutStore";

/** The film as it is, once made. */
export const useTimeline = (workId: string, enabled = true) => useQuery({ ...timelineQuery(workId), enabled });

/** The parts and slots the song makes, before the timeline is (the tracks of 生成中). */
export const useSongStructure = (workId: string, enabled = true) => useQuery({ ...songQuery(workId), enabled });

/** A slot's candidates, at most six (M7-1); distinctAssets asks for one of each video, and tag for all of a tag's. */
export const useCandidates = (workId: string, slot: number | null, distinctAssets = false, tag?: string) =>
  useQuery({ ...candidatesQuery(workId, slot ?? 0, distinctAssets, tag), enabled: slot !== null });

/** The tags above the candidates, the same for as long as the page is open. */
export function useTags(workId: string) {
  const opening = useCut((state) => state.opening);
  return useQuery(tagsQuery(useQueryClient(), workId, opening));
}

/**
 * 添加素材 · 已导入素材 (M7-4): the project's uploaded and analysed videos,
 * each with whether its preview proxy is made. Read again every poll
 * milliseconds, if given: the player asks while the shot showing, or the
 * next, waits for its proxy (docs/architecture/venus-preview-proxy.md,
 * decision 7).
 */
export const useImported = (workId: string, poll: number | false = false) =>
  useQuery({ ...importedQuery(workId), refetchInterval: poll });
