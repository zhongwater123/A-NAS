import { QueryClientProvider, useQuery } from "@tanstack/react-query";
import { Share2, X } from "lucide-react";
import {
  createContext,
  type ReactNode,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { ErrorBoundary } from "react-error-boundary";

import type { FileEntry } from "../api.generated";
import { usePeople } from "../people/people";
import type { TransferLocation } from "../transfers/api";
import { CodeMissing, lazyCode } from "../ui/lazyCode";
import {
  countUnread,
  getShare,
  listMessages,
  listShareNotifications,
  type Share,
  type ShareNotification,
  type Unread,
} from "./api";
import { Avatar, nameOf } from "./avatars";
import { errorText, shareTitle } from "./format";
import palette from "./palette.module.css";
import { noticesKey, sharesDetailKey, sharesListKey, sharesQueryClient, unreadKey } from "./queries";
import styles from "./toasts.module.css";

// The send dialog loads its code and the window's styles when first opened,
// as the windows do; the desktop starts with only the toasts.
const ShareComposer = lazyCode(() => import("./ShareComposer").then((module) => module.ShareComposer));

interface Focus {
  id: string;
  recipientId?: string;
}
interface SharesContext {
  userId: string;
  active: boolean;
  windowVisible: boolean;
  focus?: Focus;
  unread: Unread;
  open: (id: string, recipientId?: string) => void;
  compose: (entries: FileEntry[]) => void;
  refresh: () => void;
  thread: (focus?: Focus) => void;
  // Where this sign-in's saves went, by job: the job itself does not say. Kept
  // here rather than in the window, which shows one share and may be closed.
  places: Record<string, TransferLocation>;
  placed: (jobId: string, place: TransferLocation) => void;
}
const Context = createContext<SharesContext | undefined>(undefined);
export function useShares() {
  const context = useContext(Context);
  if (!context) throw new Error("SharesProvider is required");
  return context;
}
export function SharesProvider({
  userId,
  active,
  windowVisible = true,
  onOpen,
  notices,
  children,
}: {
  userId: string;
  active: boolean;
  windowVisible?: boolean;
  onOpen: () => void;
  // Where the toasts go: the desktop's stack of notices, which sets them under
  // the other features'. Without one they stay where the provider is.
  notices?: HTMLElement | null;
  children: ReactNode;
}) {
  // A keyed inner provider makes account changes discard messages, recipients and jobs immediately.
  return (
    <Provider
      key={userId}
      userId={userId}
      active={active}
      windowVisible={windowVisible}
      onOpen={onOpen}
      notices={notices}
    >
      {children}
    </Provider>
  );
}

// A toast stands for one conversation or one new share; later notices for
// it raise its count instead of stacking more toasts.
interface Toast {
  key: string;
  shareId: string;
  recipientId: string;
  kind: string;
  count: number;
  latest: number;
  share?: Share;
  author?: { id: string; username: string };
  text?: string;
}
const toastLife = 10_000;
// What a read brought for one toast: its latest notice and how many came.
interface Arrival {
  notice: ShareNotification;
  count: number;
}
// The notice cursor after a read, and what it brought to toast.
interface Notices {
  cursor: number;
  fresh: Arrival[];
}
const toastKey = (notice: ShareNotification) => `${notice.kind}:${notice.shareId}:${notice.recipientId}`;
const noUnread: Unread = { received: 0, sent: 0 };

function Provider({
  userId,
  active,
  windowVisible,
  onOpen,
  notices: noticeStack,
  children,
}: {
  userId: string;
  active: boolean;
  windowVisible: boolean;
  onOpen: () => void;
  notices?: HTMLElement | null;
  children: ReactNode;
}) {
  const [queries] = useState(sharesQueryClient);
  const [documentVisible, setDocumentVisible] = useState(document.visibilityState !== "hidden");
  useEffect(() => {
    const change = () => {
      const visible = document.visibilityState !== "hidden";
      // Discard an unfinished batch so it can be delivered from the last cursor on return.
      if (!visible) void queries.cancelQueries({ queryKey: noticesKey });
      setDocumentVisible(visible);
    };
    document.addEventListener("visibilitychange", change);
    change();
    return () => document.removeEventListener("visibilitychange", change);
  }, [queries]);
  const pollWindow = windowVisible && documentVisible;
  const [focus, setFocus] = useState<Focus>();
  const [draft, setDraft] = useState<FileEntry[]>();
  // A notice or a local change reloads the list, the unread counts and the
  // share on show.
  const changed = useCallback(() => {
    for (const queryKey of [sharesListKey, unreadKey, sharesDetailKey]) void queries.invalidateQueries({ queryKey });
  }, [queries]);
  const [toasts, setToasts] = useState<Toast[]>([]);
  // Why the send dialog closed on its own: its code did not download, which
  // lasts until a reload, or it failed.
  const [composerFailure, setComposerFailure] = useState("");
  const currentThread = useRef<Focus | undefined>(undefined);
  const visible = useRef(active);
  const inFront = active && !draft;
  useLayoutEffect(() => {
    visible.current = inFront;
  });
  // Where this browser stopped reading the account's notices.
  const key = `anas:shares:notifications:${userId}`;
  const [stored] = useState(() => {
    try {
      return Number(localStorage.getItem(key)) || 0;
    } catch {
      return 0; /* Storage unavailable. */
    }
  });
  // The notices after the cursor are read every five seconds while the page
  // shows, with the window closed too, page by page until none are left. The
  // first read catches up on the backlog without a toast for each notice: the
  // summary below says what is unread. Later reads bring the notices to
  // toast, less those of the conversation the member has in front. Neither
  // holds every notice of a long absence: the backlog only moves the cursor
  // on, and later notices fold into one entry per toast as they are read. A
  // page that fails ends the read; the next one starts again from the cursor.
  const notices = useQuery(
    {
      queryKey: noticesKey,
      enabled: documentVisible,
      queryFn: async ({ signal }): Promise<Notices> => {
        const previous = queries.getQueryData<Notices>(noticesKey);
        let cursor = previous?.cursor ?? stored;
        const fresh = new Map<string, Arrival>();
        const inFront = (item: ShareNotification) =>
          visible.current &&
          document.visibilityState !== "hidden" &&
          currentThread.current?.id === item.shareId &&
          currentThread.current?.recipientId === item.recipientId;
        for (;;) {
          const items = await listShareNotifications(cursor, signal);
          const page = items.filter((item) => item.id > cursor).sort((a, b) => a.id - b.id);
          if (!page.length) break;
          cursor = page[page.length - 1].id;
          if (previous)
            for (const notice of page) {
              if (inFront(notice)) continue;
              const key = toastKey(notice);
              const count = (fresh.get(key)?.count ?? 0) + 1;
              // A later notice moves its toast to the top.
              fresh.delete(key);
              fresh.set(key, { notice, count });
            }
          if (items.length < 100) break;
        }
        return { cursor, fresh: [...fresh.values()] };
      },
      refetchInterval: 5000,
    },
    queries,
  );
  const [noticed, setNoticed] = useState<Notices>();
  if (notices.data !== noticed) {
    setNoticed(notices.data);
    const fresh = notices.data?.fresh ?? [];
    if (fresh.length) setToasts((previous) => merge(previous, fresh));
  }
  const cursor = notices.data?.cursor ?? stored;
  useEffect(() => {
    if (cursor === stored) return;
    // The cursor moves on after the notices read up to it have been rendered,
    // never to a later one while earlier notices are still unread.
    try {
      localStorage.setItem(key, String(cursor));
    } catch {
      /* Private browsing still gets in-memory reminders. */
    }
    changed();
  }, [cursor, stored, key, changed]);
  // The error of the latest read; closing it hides it until a read fails again.
  const [closedError, setClosedError] = useState<Error | null>(null);
  const pollError = notices.error && notices.error !== closedError ? errorText(notices.error) : "";
  // The rail and the list's tabs count unread shares, with the window closed
  // too; a notice or local read reloads them, and a slow poll covers another
  // device. The server counts all of a member's shares, which the list reads
  // a page at a time. A failed read keeps the last counts; the notice poll
  // reports connection trouble.
  const unread =
    useQuery(
      {
        queryKey: unreadKey,
        queryFn: ({ signal }) => countUnread(signal),
        enabled: documentVisible,
        refetchInterval: 30_000,
      },
      queries,
    ).data ?? noUnread;
  // What was unread when the desktop opened is summarised once instead of
  // replaying every notice since this browser last looked.
  const [summary, setSummary] = useState<Unread>();
  const [summarised, setSummarised] = useState(false);
  if (!summarised && unread !== noUnread) {
    setSummarised(true);
    if (unread.received + unread.sent > 0) setSummary(unread);
  }
  const open = useCallback(
    (id: string, recipientId?: string) => {
      setFocus({ id, recipientId });
      onOpen();
    },
    [onOpen],
  );
  const thread = useCallback((value?: Focus) => {
    currentThread.current = value;
  }, []);
  const [places, setPlaces] = useState<Record<string, TransferLocation>>({});
  const placed = useCallback(
    (jobId: string, place: TransferLocation) => setPlaces((previous) => ({ ...previous, [jobId]: place })),
    [],
  );
  // Rendered from here, not by the desktop, so a toast that comes or goes renders no window.
  const stacked = (shown: ReactNode) => (noticeStack ? createPortal(shown, noticeStack) : shown);
  const dismiss = (key: string) => setToasts((previous) => previous.filter((item) => item.key !== key));
  // Toast enrichment and dismissal are local to the provider. Do not send
  // a new context value to the rail, the share window or a long conversation.
  const value = useMemo<SharesContext>(
    () => ({
      userId,
      active: inFront,
      windowVisible: pollWindow,
      focus,
      unread,
      open,
      compose: setDraft,
      refresh: changed,
      thread,
      places,
      placed,
    }),
    [userId, inFront, pollWindow, focus, unread, open, changed, thread, places, placed],
  );
  return (
    <Context.Provider value={value}>
      <QueryClientProvider client={queries}>{children}</QueryClientProvider>
      {draft && (
        <ErrorBoundary
          fallback={null}
          onError={(error) => {
            console.error("A-NAS share composer failed", error);
            setDraft(undefined);
            setComposerFailure(
              error instanceof CodeMissing
                ? "发送分享的窗口没有加载出来。A-NAS 可能刚刚更新过，重新载入页面后再分享。"
                : "发送分享的窗口出错了，请再试一次。",
            );
          }}
        >
          <Suspense fallback={null}>
            <ShareComposer
              entries={draft}
              onClose={() => setDraft(undefined)}
              onCreated={(id) => {
                setDraft(undefined);
                changed();
                open(id);
              }}
            />
          </Suspense>
        </ErrorBoundary>
      )}
      {stacked(
        (toasts.length > 0 || pollError || composerFailure || summary) && (
          <aside className={`${palette.shPalette} ${styles.shToasts}`} aria-label="分享通知" aria-live="polite">
            {composerFailure && (
              <div className={`${styles.shToast} ${styles.shToastPlain}`} role="alert">
                <span className={styles.shToastMark}>
                  <Share2 />
                </span>
                <p>{composerFailure}</p>
                <button className={styles.shToastClose} aria-label="关闭提示" onClick={() => setComposerFailure("")}>
                  <X />
                </button>
              </div>
            )}
            {pollError && (
              <div className={`${styles.shToast} ${styles.shToastPlain}`} role="status">
                <span className={styles.shToastMark}>
                  <Share2 />
                </span>
                <p>分享通知暂不可用：{pollError}</p>
                <button
                  className={styles.shToastClose}
                  aria-label="关闭通知错误"
                  onClick={() => setClosedError(notices.error)}
                >
                  <X />
                </button>
              </div>
            )}
            {summary && (
              <SummaryToast
                unread={summary}
                onOpen={() => {
                  open("");
                  setSummary(undefined);
                }}
                onClose={() => setSummary(undefined)}
              />
            )}
            {toasts
              .slice(-3)
              .reverse()
              .map((toast) => (
                <NoticeToast
                  key={toast.key}
                  toast={toast}
                  onEnrich={(value) =>
                    setToasts((previous) =>
                      previous.map((item) => (item.key === toast.key ? { ...item, ...value } : item)),
                    )
                  }
                  onOpen={() => {
                    open(toast.shareId, toast.kind === "message" ? toast.recipientId : undefined);
                    dismiss(toast.key);
                  }}
                  onClose={() => dismiss(toast.key)}
                />
              ))}
            {toasts.length > 3 && (
              <div className={styles.shToastMore}>
                <button
                  onClick={() => {
                    open("");
                    setToasts([]);
                  }}
                >
                  还有 {toasts.length - 3} 条提醒
                </button>
                <button onClick={() => setToasts([])}>全部关闭</button>
              </div>
            )}
          </aside>
        ),
      )}
    </Context.Provider>
  );
}

function merge(previous: Toast[], arrivals: Arrival[]): Toast[] {
  const next = [...previous];
  for (const { notice, count } of arrivals) {
    const key = toastKey(notice);
    const index = next.findIndex((item) => item.key === key);
    const old = index >= 0 ? next.splice(index, 1)[0] : undefined;
    // A changed toast moves to the top and fetches its newest text again,
    // showing the previous text meanwhile.
    next.push({
      ...old,
      key,
      shareId: notice.shareId,
      recipientId: notice.recipientId,
      kind: notice.kind,
      count: (old?.count ?? 0) + count,
      latest: notice.messageId ?? notice.id,
    });
  }
  return next;
}

function NoticeToast({
  toast,
  onEnrich,
  onOpen,
  onClose,
}: {
  toast: Toast;
  onEnrich: (value: Partial<Toast>) => void;
  onOpen: () => void;
  onClose: () => void;
}) {
  const people = usePeople();
  const [paused, setPaused] = useState(false);
  const message = toast.kind === "message";
  const enrich = useEffectEvent(onEnrich);
  const close = useEffectEvent(onClose);
  useEffect(() => {
    let stopped = false;
    void (async () => {
      try {
        const share = await getShare(toast.shareId);
        if (stopped || !share?.sender) return;
        let author: Toast["author"] = share.sender,
          text: string | undefined;
        if (message && toast.latest > 0) {
          const found = (await listMessages(toast.shareId, toast.recipientId, toast.latest - 1)).items?.find(
            (item) => item.id === toast.latest,
          );
          if (found) {
            author = found.sender;
            text = found.text;
          }
        }
        if (!stopped) enrich({ share, author, text });
      } catch {
        /* The plain wording still says what happened. */
      }
    })();
    return () => {
      stopped = true;
    };
  }, [toast.shareId, toast.recipientId, toast.latest, message]);
  useEffect(() => {
    if (paused) return;
    const timer = setTimeout(() => close(), toastLife);
    return () => clearTimeout(timer);
  }, [paused, toast.latest]);
  const who = toast.author ? nameOf(people, toast.author.id, toast.author.username) : "";
  const title = message ? (who ? `${who} 回复了你` : "分享有新回复") : who ? `${who} 分享了文件` : "收到新的文件分享";
  const body = message ? toast.text : toast.share && shareTitle(toast.share);
  return (
    <div
      className={styles.shToast}
      onPointerEnter={() => setPaused(true)}
      onPointerLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={() => setPaused(false)}
    >
      <button className={styles.shToastOpen} onClick={onOpen}>
        {toast.author ? (
          <Avatar
            people={people}
            id={toast.author.id}
            username={toast.author.username}
            size="md"
            className={styles.shToastAvatar}
          />
        ) : (
          <span className={styles.shToastMark}>
            <Share2 />
          </span>
        )}
        <span className={styles.shToastCopy}>
          <strong>
            {title}
            {toast.count > 1 && <em>{message ? `${toast.count} 条` : `${toast.count} 个`}</em>}
          </strong>
          {body && <span className={styles.shToastBody}>{body}</span>}
          <small>点击查看</small>
        </span>
      </button>
      <button className={styles.shToastClose} aria-label="关闭分享通知" onClick={onClose}>
        <X />
      </button>
    </div>
  );
}

function SummaryToast({ unread, onOpen, onClose }: { unread: Unread; onOpen: () => void; onClose: () => void }) {
  const [paused, setPaused] = useState(false);
  const close = useEffectEvent(onClose);
  useEffect(() => {
    if (paused) return;
    const timer = setTimeout(() => close(), toastLife);
    return () => clearTimeout(timer);
  }, [paused]);
  const parts = [unread.received && `${unread.received} 个收到的分享`, unread.sent && `${unread.sent} 个发出的分享`]
    .filter(Boolean)
    .join("、");
  return (
    <div className={styles.shToast} onPointerEnter={() => setPaused(true)} onPointerLeave={() => setPaused(false)}>
      <button className={styles.shToastOpen} onClick={onOpen}>
        <span className={styles.shToastMark}>
          <Share2 />
        </span>
        <span className={styles.shToastCopy}>
          <strong>有未读的分享</strong>
          <span className={styles.shToastBody}>{parts}有新内容</span>
          <small>点击查看</small>
        </span>
      </button>
      <button className={styles.shToastClose} aria-label="关闭分享通知" onClick={onClose}>
        <X />
      </button>
    </div>
  );
}
