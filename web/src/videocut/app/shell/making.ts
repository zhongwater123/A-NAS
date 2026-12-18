// What making a film takes, on the prepare page and on the film page while it
// is made or failed: the catalog of songs, aspects and styles, and 开始生成,
// 重试 and 返回准备.
import { useQuery, useQueryClient } from "@tanstack/react-query";

import { catalogQuery, prepareAgain, retryGeneration, settingsScope, startGeneration } from "../../model/prepare";
import { useSay, useWorkMutation } from "./say";

/** The songs, aspects and styles a film can take (M4). */
export const useCatalog = () => useQuery(catalogQuery());

/** 开始生成 (M4-5) and retrying a failed project (M5-3). */
export function useGenerate(workId: string) {
  const say = useSay();
  // Once generating was asked for, the desktop's Venus upload takes the
  // selected files to the photo library (#780).
  const client = useQueryClient();
  const start = useWorkMutation(() => startGeneration(client, workId), settingsScope(workId));
  // A failure in the upload step is retried by uploading again (失败 · 上传).
  const again = useWorkMutation(() => retryGeneration(workId));
  const prepare = useWorkMutation(() => prepareAgain(workId));
  // The page fires these and forgets them.
  return {
    start: () => say(start.mutateAsync()).then(() => undefined),
    retry: () => say(again.mutateAsync()).then(() => undefined),
    prepare: () => say(prepare.mutateAsync()).then(() => undefined),
    starting: start.isPending || again.isPending || prepare.isPending,
  };
}
