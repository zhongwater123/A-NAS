// The film page's assistant (M8): its conversation, which goes with the
// page, its model reached ahead and kept running, a sentence and a rating.
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";

import type { AssistantRating } from "../../api/client";
import {
  askAssistant,
  KEEP_WARM,
  leave,
  rate as rateReply,
  searchQuery,
  warmQuery,
  warmTried,
} from "../../model/assistant";
import { requestKey } from "../../model/requestKey";
import { trackSearch } from "../../model/track";
import { failureOf, useAnnounce } from "../shell/announce";
import { usePageLeave } from "../shell/resources";
import { useShown } from "../shell/shown";
import { awaitingReply, type ChatEntry, useCut, useCutStore } from "./cutStore";

export { ASSISTANT_TIMEOUT, KEEP_WARM, WARM_AGAIN } from "../../model/assistant";

/**
 * The assistant's conversation of this opening of the film page goes when the
 * page does (#887 12e, 决策 9): every sentence of the opening carried its name
 * (useCutStore's opening), and leaving says so, once a sentence was sent. The
 * server removes it after two hours unused anyway, should this not get through.
 * A page the browser kept and shows again left its conversation already, so
 * it takes a new name: its next sentence begins another conversation.
 */
export function useAssistantLeave(workId: string) {
  const store = useCutStore();
  const client = useQueryClient();
  usePageLeave(
    () => {
      const { chat, opening } = store.get();
      if (chat.length === 0 && !warmTried(client, workId, opening)) return;
      leave(workId, opening);
    },
    () => store.set({ opening: requestKey() }),
  );
}

/**
 * The member's model is started on demand, which took more than a
 * sentence's 20 seconds on the 12-08 demo: the assistant reaches it ahead
 * when it shows and when the box is focused (the function answered), so
 * that the sentence finds it running.
 */
export function useAssistantWarm(workId: string) {
  const client = useQueryClient();
  const opening = useCut((state) => state.opening);
  useQuery(warmQuery(workId, opening));
  return useCallback(() => void client.prefetchQuery(warmQuery(workId, opening)), [client, workId, opening]);
}

/**
 * While the made film's page is shown, it keeps the member's model running
 * (the user's choice of 12-08): reached once a minute, and when the tab is
 * shown again; nothing while the tab is hidden or the 剪辑中心 window
 * minimized (#963 review), so the model may stop.
 */
export function useKeepAssistantWarm(workId: string, enabled: boolean) {
  const opening = useCut((state) => state.opening);
  const shown = useShown();
  useQuery({
    ...warmQuery(workId, opening),
    enabled: enabled && shown,
    refetchInterval: KEEP_WARM,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
  });
}

/**
 * A sentence to the assistant (M8), about a shot when slot is given. The
 * sentence and the reply go into the page's conversation (useCutStore's
 * chat), so it outlasts the panel: the reply lands there even if the member
 * turned to 分镜 meanwhile. One at a time: while the reply is awaited
 * (awaitingReply) another sentence is not sent. A reply not there in 30
 * seconds is given up for 搜索超时; one the server answers 503, VideoCut or
 * the assistant's model out of reach, leaves 搜索暂不可用 (#952 P2-2, PRD
 * A.5); any other failure leaves 这次没查到 (the page cannot tell a search
 * from a question before the reply). Either
 * way the conversation says so, then send throws, so the sentence is never
 * left waiting.
 *
 * rate keeps a reply's 赞 or 踩 (M8-7), the sample's too; none takes it
 * back. It answers whether the server took it, and says a refusal here.
 */
export function useAssistant(workId: string) {
  const store = useCutStore();
  const announce = useAnnounce();
  const mutation = useMutation({
    mutationFn: async ({ text, slot }: { text: string; slot?: number }) => {
      if (awaitingReply(store.get())) throw new Error("a reply is awaited");
      const add = (entry: ChatEntry) => store.set({ chat: [...store.get().chat, entry] });
      add(slot === undefined ? { from: "member", text } : { from: "member", text, slot });
      const searched = trackSearch(workId, text);
      const answer = await askAssistant(workId, text, slot, store.get().opening);
      if ("reply" in answer) {
        add({ from: "assistant", reply: answer.reply });
        searched(answer.reply);
        return answer.reply;
      }
      add({ from: "assistant", failed: answer.failed });
      // The page's events say a 503 apart too (#980 review).
      searched({
        failed:
          answer.failed === "searchUnavailable" ? "unavailable" : answer.failed === "timeout" ? "timeout" : "error",
      });
      throw answer.error;
    },
  });
  const rate = useCallback(
    async (messageId: string, rating: AssistantRating): Promise<boolean> => {
      try {
        await rateReply(workId, messageId, rating);
      } catch (error) {
        announce({ kind: "failed", failure: failureOf(error) });
        return false;
      }
      const rated = (entry: ChatEntry): ChatEntry => {
        if (!("reply" in entry) || entry.reply.id !== messageId) return entry;
        const { reply } = entry;
        return rating.rating === "none"
          ? { from: "assistant", reply }
          : { from: "assistant", reply, rating: rating.rating };
      };
      store.set({ chat: store.get().chat.map(rated) });
      return true;
    },
    [workId, store, announce],
  );
  return { send: mutation.mutateAsync, sending: mutation.isPending, rate };
}

/** Videos for a slot by what they show, in the opening's conversation but not shown in it. */
export function useSearch(workId: string, slot: number, text: string, assetId: string) {
  const opening = useCut((state) => state.opening);
  return useQuery(searchQuery(workId, slot, text, assetId, opening));
}
