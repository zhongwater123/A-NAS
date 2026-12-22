import { type InfiniteData, useInfiniteQuery, useMutation } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";

import { APIError } from "../api/client";
import { addWallMessage, deleteComment, type FamilyComment, familyError, listWall, requestKey } from "./api";
import { useDraft } from "./drafts";
import { familyQueryClient } from "./queries";

type Page =
  | { kind: "history"; items: FamilyComment[]; next?: string }
  | { kind: "receipt"; items: FamilyComment[]; error: string }
  | { kind: "denied"; error: string };
type WallData = InfiniteData<Page, string>;
type Receipt = { kind: "sent"; note: FamilyComment } | { kind: "deleted"; id: string };
// Generate a key only when submitted. Retrying the same draft after a lost
// response must replay the receipt, even if the first write succeeded.
function newDraft(text: string) {
  let key: string | undefined;
  return { text, send: (babyId: string) => addWallMessage(babyId, text.trim(), (key ??= requestKey())) };
}

async function readPage(babyId: string, cursor: string, signal: AbortSignal): Promise<Page> {
  try {
    return { kind: "history", ...(await listWall(babyId, cursor, signal)) };
  } catch (error) {
    // A confirmed denial is a response with no usable notes or cursor, not a
    // transient failure of the last successful read.
    if (error instanceof APIError && (error.status === 401 || error.status === 403 || error.status === 404))
      return { kind: "denied", error: familyError(error) };
    throw error;
  }
}

function applyReceipt(data: WallData | undefined, receipt: Receipt, error: string): WallData | undefined {
  if (!data)
    return receipt.kind === "sent"
      ? { pages: [{ kind: "receipt", items: [receipt.note], error }], pageParams: [""] }
      : undefined;
  const id = receipt.kind === "sent" ? receipt.note.id : receipt.id;
  return {
    ...data,
    pages: data.pages.map((page, index) => {
      if (page.kind === "denied") return page;
      const prepend = receipt.kind === "sent" && index === 0;
      if (!prepend && !page.items.some((note) => note.id === id)) return page;
      const items = page.items.filter((note) => note.id !== id);
      if (prepend) items.unshift(receipt.note);
      return { ...page, items, ...(page.kind === "receipt" && error ? { error } : {}) };
    }),
  };
}

export function useWall(userId: string, babyId: string, onWriteError: (error: unknown) => void) {
  const [queries] = useState(familyQueryClient);
  const [draft, setDraft] = useDraft(`wall/${babyId}`, () => newDraft(""));
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // Lists belong to this mounted wall; the user and channel also fence the
  // query key. The server supplies every cursor and its ordering.
  const queryKey = ["family", "wall", userId, babyId] as const;
  const wall = useInfiniteQuery(
    {
      queryKey,
      queryFn: ({ pageParam, signal }) => readPage(babyId, pageParam, signal),
      initialPageParam: "",
      getNextPageParam: (page) => (page.kind === "history" ? page.next || undefined : undefined),
    },
    queries,
  );
  const first = wall.data?.pages[0];
  const denied = wall.data?.pages.find((page) => page.kind === "denied");

  // An in-flight fetchNextPage would append its captured pages and overwrite
  // a confirmed receipt. Cancel the exact read before updating any page.
  // Recheck after awaiting cancellation: another receipt may have resumed
  // the same read. Apply to current data, never to a saved snapshot.
  const publish = async (receipt: Receipt) => {
    let resume: "first" | "older" | undefined;
    while (mounted.current) {
      const current = queries.getQueryState<WallData>(queryKey);
      if (!current || current.data?.pages.some((page) => page.kind === "denied")) return;
      if (current.fetchStatus === "fetching") {
        resume = current.fetchMeta?.fetchMore ? "older" : "first";
        await queries.cancelQueries({ queryKey, exact: true });
        continue;
      }
      const error = current.error ? familyError(current.error) : "";
      queries.setQueryData<WallData>(queryKey, (data) => applyReceipt(data, receipt, error));
      // Only resume the read which was already requested. With a confirmed
      // first page there is no first-page refetch; the older page uses next.
      if (resume === "first") void wall.refetch({ cancelRefetch: false });
      if (resume === "older") void wall.fetchNextPage({ cancelRefetch: false });
      return;
    }
  };

  const sendKey = [...queryKey, "send"] as const;
  const writeFailed = (error: unknown) => {
    if (mounted.current) onWriteError(error);
  };
  const send = useMutation(
    {
      mutationKey: sendKey,
      mutationFn: (submitted: typeof draft) => submitted.send(babyId),
      onSuccess: (note, submitted) => {
        // The user may have already written another draft, even with the same
        // text. The draft outlives this wall, so it is sent either way.
        setDraft((current) => (current === submitted ? newDraft("") : current));
        if (!mounted.current) return;
        return publish({ kind: "sent", note });
      },
      onError: writeFailed,
    },
    queries,
  );
  const remove = useMutation(
    {
      mutationKey: [...queryKey, "delete"],
      mutationFn: deleteComment,
      onSuccess: (_, id) => publish({ kind: "deleted", id }),
      onError: writeFailed,
    },
    queries,
  );

  const reading = !denied && (wall.isPending || (wall.isFetching && first?.kind !== "history"));
  const error =
    denied?.error ??
    (reading
      ? ""
      : wall.error && !wall.isFetchNextPageError
        ? familyError(wall.error)
        : first?.kind === "receipt"
          ? first.error
          : "");
  return {
    draft: draft.text,
    edit: (text: string) => setDraft(() => newDraft(text)),
    denied: Boolean(denied),
    sending: send.isPending,
    send: () => {
      // sending shows a moment later, so a second press in that moment is
      // told from the mutation itself; it would send the message twice.
      if (!denied && draft.text.trim() && !queries.isMutating({ mutationKey: sendKey, exact: true }))
        send.mutate(draft);
    },
    remove: remove.mutate,
    messages: useMemo(
      () => (denied ? [] : (wall.data?.pages.flatMap((page) => (page.kind === "denied" ? [] : page.items)) ?? [])),
      [denied, wall.data],
    ),
    hasHistory: !denied && first?.kind === "history",
    reading,
    error,
    olderError: !denied && wall.isFetchNextPageError ? familyError(wall.error) : "",
    hasOlder: !denied && wall.hasNextPage,
    fetching: wall.isFetching,
    readOlder: () => void wall.fetchNextPage({ cancelRefetch: false }),
    retry: () => {
      if (denied) {
        // Drop every older page before retrying. If that new first read is
        // pending or fails, only the denial remains, never the old history.
        queries.setQueryData<WallData>(queryKey, { pages: [denied], pageParams: [""] });
      }
      void wall.refetch({ cancelRefetch: false });
    },
  };
}
