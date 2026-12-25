// What making a film takes, on the prepare page and on the film page while it
// is made or failed: the catalog of songs, aspects and styles, and 开始生成,
// 重试 and 返回准备.
import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { catalogQuery, type Generation, generationKey, generationMutation } from "../../model/prepare";
import { useSay } from "./say";

/** The songs, aspects and styles a film can take (M4). */
export const useCatalog = () => useQuery(catalogQuery());

/**
 * 开始生成 (M4-5) and retrying a failed project (M5-3), one at a time in the
 * window. Once generating was asked for, the desktop's Venus upload takes the
 * selected files to the photo library (#780); a failure in the upload step is
 * retried by uploading again (失败 · 上传).
 */
export function useGenerate(workId: string) {
  const say = useSay();
  const client = useQueryClient();
  const mutationKey = generationKey(workId);
  const { mutateAsync } = useMutation(generationMutation(client, workId));
  const run = async (action: Generation) => {
    // A second click can arrive before React disables the buttons.
    if (client.isMutating({ mutationKey })) return;
    await say(mutateAsync(action));
  };
  return {
    start: () => run("start"),
    retry: () => run("retry"),
    prepare: () => run("prepare"),
    starting: useIsMutating({ mutationKey }) > 0,
  };
}
