// The assistant's requests (M8): a sentence and its reply, given up after
// ASSISTANT_TIMEOUT; a reply's 赞 or 踩; reaching the member's model ahead
// (a warm-up query per opening of the film page); and leaving the
// conversation with the page. The conversation itself is the page's
// (useCutStore's chat, app/cut/assistant.ts's useAssistant).
import { type QueryClient, queryOptions } from "@tanstack/react-query";

import { APIError } from "../../api/client";
import {
  type AssistantRating,
  type AssistantReply,
  ask,
  leaveConversation,
  rateReply,
  warmConversation,
} from "../api/client";

// ASSISTANT_TIMEOUT is how long the page waits for a reply (M8-1): then the
// request is given up, and the box is free again.
export const ASSISTANT_TIMEOUT = 30_000;

// WARM_AGAIN is how long a warm-up the server answered holds: the page
// reaches the member's model ahead again only after it.
export const WARM_AGAIN = 30_000;
// KEEP_WARM is how often the film page reaches it while shown: well within
// the two and a half minutes the server keeps the connection after, so the
// model, which stops once nothing is connected, keeps running.
export const KEEP_WARM = 60_000;

/** Why no reply came: given up after ASSISTANT_TIMEOUT, VideoCut or the model out of reach (503), or else. */
export type AskFailure = "timeout" | "searchUnavailable" | "failed";

/**
 * askAssistant sends a sentence, about a shot when slot is given, in the
 * conversation named opening. It answers the reply, or why none came with
 * the error as it came.
 */
export async function askAssistant(
  workId: string,
  text: string,
  slot: number | undefined,
  opening: string,
): Promise<{ reply: AssistantReply } | { failed: AskFailure; error: unknown }> {
  const given = new AbortController();
  const timer = setTimeout(() => given.abort(), ASSISTANT_TIMEOUT);
  try {
    return { reply: await ask(workId, text, slot, opening, given.signal) };
  } catch (error) {
    const down = error instanceof APIError && error.status === 503;
    return { failed: given.signal.aborted ? "timeout" : down ? "searchUnavailable" : "failed", error };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Videos for a slot by what they show, one of each: the 画面 panel's search, apart from the conversation; and the tag
 * they are the pictures of, where the text named one and the server had it.
 */
export const searchQuery = (workId: string, slot: number, text: string, assetId: string, opening: string) =>
  queryOptions({
    queryKey: ["videocut", "work", workId, "search", opening, slot, text, assetId] as const,
    enabled: !!text,
    retry: false,
    gcTime: 0,
    queryFn: async ({ signal }) => {
      const given = AbortSignal.any([signal, AbortSignal.timeout(ASSISTANT_TIMEOUT)]);
      const reply = await ask(workId, text, slot, opening, given, true);
      if (reply.kind !== "results" && reply.kind !== "none_found") throw new Error(reply.kind);
      return { items: reply.group?.items ?? [], tag: reply.group?.tag };
    },
  });

/** Keeps a reply's 赞 or 踩 (M8-7). */
export const rate = (workId: string, messageId: string, rating: AssistantRating) =>
  rateReply(workId, messageId, rating);

/** Says the opening's conversation is left; its failure is nobody's business. */
export const leave = (workId: string, opening: string) =>
  void leaveConversation(workId, opening).catch(() => undefined);

// A warm-up is a query of the opening (#963 review): TanStack Query keeps
// one going at a time, holds one answered for WARM_AGAIN, and tries again on
// the next ask after one that failed. Another opening is another query.
// Not under the work's key: refreshing the work does not reach the model.
const warmKey = (workId: string, opening: string) => ["videocut", "warm", workId, opening] as const;
export const warmQuery = (workId: string, opening: string) =>
  queryOptions({
    queryKey: warmKey(workId, opening),
    queryFn: () => warmConversation(workId, opening).then(() => true),
    staleTime: WARM_AGAIN,
  });

// warmTried is whether this opening reached for the model: a warmed opening
// is left as one asked, even when the answer did not come.
export function warmTried(client: QueryClient, workId: string, opening: string): boolean {
  const state = client.getQueryState(warmKey(workId, opening));
  return !!state && (state.dataUpdateCount > 0 || state.errorUpdateCount > 0 || state.fetchStatus === "fetching");
}
