import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowDown, LockKeyhole, Send, X } from "lucide-react";
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { APIError, watchSession } from "../api/client";
import { usePeople } from "../people/people";
import {
  type Message,
  markRead,
  messagePageSize,
  readConversationPage,
  requestKey,
  type Share,
  sendMessage,
} from "./api";
import { Avatar, nameOf } from "./avatars";
import { EmojiInput } from "./EmojiInput";
import { clock, dayLabel, errorText, isActive, receipt } from "./format";
import { threadKey } from "./queries";
import { useShares } from "./SharesProvider";
import styles from "./shares.module.css";

const pollInterval = 3000;
const noMessages: Message[] = [];
interface Read {
  shareId: string;
  recipientId: string;
  through: number;
}
interface ReplyDraft {
  text: string;
  error: string;
  pendingKey?: string;
  // A confirmed reply clears the editor, but the follow-up read can fail.
  // Keep other keys until the corresponding words appear in this discussion.
  uncertain: ReadonlyMap<string, { key: string; after: number; checkHistory: boolean }>;
}
const emptyDraft: ReplyDraft = { text: "", error: "", uncertain: new Map() };

// The thread query's data. messages is the history as last read to its end,
// absent until a read completes and after a denial. A catch-up that a transient
// failure broke off keeps its whole pages in pending, beside the history they
// continue, so the next poll resumes after them; they are neither shown nor
// read until their batch reaches its last page.
interface History {
  messages?: Message[];
  pending?: Message[];
  error?: APIError;
}

const transient = (error: APIError) => error.status >= 500 || (error.status === 0 && error.code === "network_error");

// useThread keeps one private conversation of a share current. It runs while
// the conversation is collapsed too, so the header can show the newest line.
// Each conversation is a query of its own, so a switch to another recipient
// never shows, or marks read, the previous one for a render.
export function useThread(shareId: string, recipientId: string, visible = true) {
  const queries = useQueryClient();
  const key = useMemo(() => threadKey(shareId, recipientId), [shareId, recipientId]);
  // Disabling a Query stops the timer but does not cancel an already started
  // fetch. Minimize/visibility loss ends this visit's uncommitted catch-up.
  useLayoutEffect(() => {
    if (!visible) void queries.cancelQueries({ queryKey: key, exact: true });
  }, [queries, key, visible]);
  const thread = useQuery({
    queryKey: key,
    // Messages are append-only. Keep the cached list on an idle poll and
    // reuse its message objects on append, without a full history comparison.
    structuralSharing: false,
    queryFn: async ({ signal }): Promise<History> => {
      const base = queries.getQueryData<History>(key);
      const committed = base?.messages;
      const previous = committed ?? noMessages;
      const collected = base?.pending ? [...base.pending] : [];
      const sameSession = watchSession();
      let after = collected.at(-1)?.id ?? previous.at(-1)?.id ?? 0;
      try {
        for (;;) {
          signal.throwIfAborted();
          if (!sameSession()) throw new DOMException("Session changed", "AbortError");
          const page = await readConversationPage(shareId, recipientId, after, signal);
          signal.throwIfAborted();
          if (!sameSession()) throw new DOMException("Session changed", "AbortError");
          // The store appends per-thread LastMessage+1 and returns ID>after
          // in order. Repeats, gaps and out-of-order rows cannot establish a
          // safe continuation point or certify that this batch is complete.
          for (const message of page) {
            if (message.id !== after + 1) throw new APIError(200, "malformed_response");
            after = message.id;
          }
          collected.push(...page);
          if (page.length < messagePageSize) break;
        }
        if (!collected.length && committed && !base?.error) return base;
        return { messages: collected.length ? previous.concat(collected) : previous };
      } catch (error) {
        // Only this visit's own answer decides the next state; a cancelled or
        // superseded read leaves the data to Query.
        if (
          signal.aborted ||
          !sameSession() ||
          queries.getQueryData<History>(key) !== base ||
          !(error instanceof APIError)
        )
          throw error;
        // A denial ends the history, and with it every cursor.
        if (error.status === 401 || error.status === 403 || error.status === 404) return { error };
        // Only valid whole pages survive a transient failure; other failures
        // start the next catch-up again after the history as last read.
        const pending = transient(error) && collected.length ? collected : undefined;
        return { messages: committed, pending, error };
      }
    },
    enabled: Boolean(recipientId) && visible,
    refetchInterval: pollInterval,
  });
  const history = thread.data;
  const error = thread.error ?? history?.error;
  return {
    messages: history?.messages ?? noMessages,
    error: error ? errorText(error) : "",
    loaded: history?.messages !== undefined,
  };
}
export type Thread = ReturnType<typeof useThread>;

// refused says that an answer came back and it was a refusal (4xx).
const refused = (error: unknown): error is APIError =>
  error instanceof APIError && error.status >= 400 && error.status < 500;

// A run is consecutive messages from one person within five minutes; it
// shares one avatar and one time.
const sameRun = (a: Message | undefined, b: Message | undefined) =>
  !!a &&
  !!b &&
  a.sender.id === b.sender.id &&
  Math.abs(new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()) < 300_000 &&
  dayLabel(a.createdAt) === dayLabel(b.createdAt);

export function Conversation({
  share,
  recipientId,
  thread,
  shown,
  visible,
  docked,
  onRecipient,
  onClose,
}: {
  share: Share;
  recipientId: string;
  thread: Thread;
  // shown: the panel is open; visible: open and not covered by a dialog.
  shown: boolean;
  visible: boolean;
  docked: boolean;
  onRecipient: (id: string) => void;
  onClose: () => void;
}) {
  const context = useShares();
  const people = usePeople();
  const queries = useQueryClient();
  // ShareDetail stays mounted when its chat is collapsed and is keyed by the
  // selected share. Drafts live only in that open share, never in query data.
  const [drafts, setDrafts] = useState(() => new Map<string, ReplyDraft>());
  const draft = drafts.get(recipientId) ?? emptyDraft;
  const { text, error: sendError } = draft;
  const busy = draft.pendingKey !== undefined;
  const sending = useRef(new Set<string>());
  const updateDraft = (update: (current: ReplyDraft) => ReplyDraft) => {
    setDrafts((current) => {
      const before = current.get(recipientId) ?? emptyDraft;
      const next = update(before);
      if (next === before) return current;
      const updated = new Map(current);
      if (next === emptyDraft) updated.delete(recipientId);
      else updated.set(recipientId, next);
      return updated;
    });
  };
  const setText = (value: string) =>
    updateDraft((current) => (current.pendingKey || current.text === value ? current : { ...current, text: value }));
  const [documentVisible, setDocumentVisible] = useState(document.visibilityState !== "hidden");
  const log = useRef<HTMLDivElement>(null);
  const [scroll, setScroll] = useState({ recipientId, atBottom: true });
  if (scroll.recipientId !== recipientId) setScroll({ recipientId, atBottom: true });
  const { atBottom } = scroll;
  const setAtBottom = (value: boolean) =>
    setScroll((current) =>
      current.recipientId === recipientId && current.atBottom !== value ? { recipientId, atBottom: value } : current,
    );
  const through = useRef(0);
  const { messages } = thread;
  const sender = share.sender.id === context.userId;
  const contact = share.recipients.find((item) => item.userId === recipientId);
  const active = context.active && documentVisible && visible;
  const open = isActive(share);
  const { thread: setThread, refresh } = context;
  // The read position the conversation shows now; an acknowledgement that a
  // newer one replaced, or whose conversation closed, stops retrying.
  const wanted = useRef<Read | undefined>(undefined);
  const {
    mutate: acknowledge,
    failureReason: readFailure,
    reset: forgetRead,
  } = useMutation({
    mutationFn: async (read: Read) => {
      if (wanted.current === read) await markRead(read.shareId, read.recipientId, read.through);
    },
    // An acknowledgement lost to the connection or the server is sent again
    // until it arrives, even when no new message comes to send it again; the
    // server only moves the cursor on. One the server refused stays refused.
    retry: (_, error) => !refused(error),
    retryDelay: pollInterval,
    onSuccess: (_, read) => {
      if (wanted.current !== read) return;
      through.current = read.through;
      refresh();
    },
  });
  const readError = readFailure ? errorText(readFailure) : "";
  useEffect(() => {
    through.current = 0;
    forgetRead();
  }, [recipientId, forgetRead]);
  useEffect(() => {
    const change = () => setDocumentVisible(document.visibilityState !== "hidden");
    document.addEventListener("visibilitychange", change);
    return () => document.removeEventListener("visibilitychange", change);
  }, []);
  useEffect(() => {
    setThread(active ? { id: share.id, recipientId } : undefined);
    return () => setThread(undefined);
  }, [share.id, recipientId, active, setThread]);
  useEffect(() => {
    if (!active || !atBottom || !messages.length) return;
    const last = messages[messages.length - 1].id;
    if (last <= through.current) return;
    if (log.current) log.current.scrollTop = log.current.scrollHeight;
    // React has committed the actual thread before its read cursor advances.
    const read = { shareId: share.id, recipientId, through: last };
    wanted.current = read;
    acknowledge(read);
    return () => {
      if (wanted.current === read) wanted.current = undefined;
    };
  }, [active, atBottom, messages, share.id, recipientId, acknowledge]);
  const send = async () => {
    if (busy || sending.current.has(recipientId) || !text.trim() || !open || !contact) return;
    // Editing the draft is not a send: a key belongs to the text it was sent with.
    const previous = draft.uncertain.get(text);
    const delivered =
      previous?.checkHistory &&
      messages.some(
        (message) => message.id > previous.after && message.sender.id === context.userId && message.text === text,
      );
    const retry = delivered ? undefined : previous;
    const after = retry?.after ?? Math.max(contact.lastMessage, messages.at(-1)?.id ?? 0);
    let key: string;
    try {
      key = retry?.key ?? requestKey();
    } catch (error) {
      updateDraft((current) => ({ ...current, error: errorText(error) }));
      return;
    }
    sending.current.add(recipientId);
    updateDraft((current) => ({ ...current, pendingKey: key, error: "" }));
    try {
      await sendMessage(share.id, { recipientId, requestId: key, text }, context.userId);
      setAtBottom(true);
      updateDraft((current) => {
        if (current.pendingKey !== key) return current;
        if (!current.uncertain.size) return emptyDraft;
        const uncertain = new Map(current.uncertain);
        uncertain.delete(text);
        for (const [words, lost] of uncertain) uncertain.set(words, { ...lost, checkHistory: true });
        return uncertain.size ? { ...emptyDraft, uncertain } : emptyDraft;
      });
      // The currently rendered thread can have changed during the send.
      void queries.invalidateQueries({ queryKey: threadKey(share.id, recipientId), exact: true });
      refresh();
    } catch (error) {
      // Only a refusal the NAS itself worded proves that it stored nothing.
      const rejected =
        refused(error) &&
        error.status !== 408 &&
        error.code !== "request_failed" &&
        error.code !== "malformed_response";
      updateDraft((current) =>
        current.pendingKey === key
          ? {
              ...current,
              pendingKey: undefined,
              error: errorText(error),
              // A refusal does not settle a previous uncertain send.
              uncertain: rejected
                ? current.uncertain
                : new Map(current.uncertain).set(text, { key, after, checkHistory: false }),
            }
          : current,
      );
    } finally {
      sending.current.delete(recipientId);
    }
  };
  const otherId = sender ? recipientId : share.sender.id;
  const otherName = sender ? nameOf(people, recipientId) : nameOf(people, share.sender.id, share.sender.username);
  const otherRead = sender ? contact?.readThrough : contact?.senderReadThrough;
  const lastOwn = messages.findLast((message) => message.sender.id === context.userId);
  const state = sender && contact ? receipt(contact) : undefined;
  const error = thread.error || readError || sendError;
  return (
    <aside className={`${styles.shChat}${docked ? " docked" : ` ${styles.drawer}`}`} hidden={!shown} aria-label="私聊">
      <header className={styles.shChatHead}>
        {sender && share.recipients.length > 1 && (
          <div className={styles.shChatPeople} aria-label="选择接收者">
            {share.recipients.map((item) => (
              <button
                key={item.userId}
                aria-label={nameOf(people, item.userId)}
                title={nameOf(people, item.userId)}
                aria-pressed={item.userId === recipientId}
                onClick={() => onRecipient(item.userId)}
              >
                <Avatar people={people} id={item.userId} size="md" />
                {item.lastMessage > item.senderReadThrough && item.userId !== recipientId && (
                  <span className={styles.shDot} />
                )}
              </button>
            ))}
          </div>
        )}
        <div className={styles.shChatWho}>
          {!(sender && share.recipients.length > 1) && (
            <Avatar people={people} id={otherId} username={sender ? undefined : share.sender.username} size="md" />
          )}
          <span className={styles.shChatWhoText}>
            <strong>{otherName}</strong>
            {state ? (
              <small className={`${styles[`tone-${state.tone}`] ?? ""}`}>{state.text}</small>
            ) : (
              <small>
                <LockKeyhole />
                仅你们两人可见
              </small>
            )}
          </span>
          <button className={styles.shIconBtn} aria-label="收起私聊" title="收起" onClick={onClose}>
            <X />
          </button>
        </div>
      </header>
      <div
        ref={log}
        className={styles.shThread}
        role="log"
        aria-label="分享私聊"
        onScroll={() => {
          const list = log.current;
          if (list) setAtBottom(list.scrollHeight - list.scrollTop - list.clientHeight < 48);
        }}
      >
        {messages.map((message, index) => {
          const previous = messages[index - 1],
            next = messages[index + 1];
          const own = message.sender.id === context.userId;
          const first = !sameRun(previous, message),
            last = !sameRun(message, next);
          const newDay = !previous || dayLabel(previous.createdAt) !== dayLabel(message.createdAt);
          return (
            <Fragment key={message.id}>
              {newDay && (
                <div className={styles.shDay}>
                  <span>{dayLabel(message.createdAt)}</span>
                </div>
              )}
              <article
                className={`${styles.shMsg}${own ? ` ${styles.own}` : ""}${first ? ` ${styles.first}` : ""}${last ? ` ${styles.last}` : ""}`}
              >
                {!own && (
                  <span className={styles.shMsgFace}>
                    {first && (
                      <Avatar people={people} id={message.sender.id} username={message.sender.username} size="sm" />
                    )}
                  </span>
                )}
                <div className={styles.shMsgBody}>
                  <p
                    title={`${nameOf(people, message.sender.id, message.sender.username)} · ${clock(message.createdAt)}`}
                  >
                    {message.text}
                  </p>
                  {last && (
                    <small>
                      <time dateTime={message.createdAt}>{clock(message.createdAt)}</time>
                      {message === lastOwn && <span>{(otherRead ?? 0) >= message.id ? "已读" : "未读"}</span>}
                    </small>
                  )}
                </div>
              </article>
            </Fragment>
          );
        })}
        {!messages.length && thread.loaded && <p className={styles.shThreadEmpty}>还没有消息</p>}
      </div>
      {!atBottom && (
        <button
          className={styles.shLatest}
          onClick={() => {
            if (log.current) log.current.scrollTop = log.current.scrollHeight;
            setAtBottom(true);
          }}
        >
          <ArrowDown />
          回到最新消息
        </button>
      )}
      {error && (
        <p role="alert" className={`${styles.shAlert} ${styles.shChatAlert}`}>
          {error}
        </p>
      )}
      {open ? (
        <form
          className={styles.shChatCompose}
          onSubmit={(event) => {
            event.preventDefault();
            void send();
          }}
        >
          <EmojiInput
            variant="chat"
            label="回复"
            placeholder={`发消息给 ${otherName}`}
            value={text}
            onChange={setText}
            disabled={busy}
            onEnter={() => void send()}
            trailing={
              <button
                type="submit"
                className={styles.shSend}
                aria-label="发送回复"
                title="发送 (Enter)"
                disabled={busy || !text.trim()}
              >
                <Send />
              </button>
            }
          />
        </form>
      ) : (
        <p className={styles.shChatEnded}>分享已结束，不能再回复</p>
      )}
    </aside>
  );
}
