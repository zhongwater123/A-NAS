import { useQuery } from "@tanstack/react-query";
import { Check, ChevronDown, Crosshair, Download, FileCode2, Globe, TriangleAlert, X } from "lucide-react";
import type { ReactNode } from "react";
import { useCallback, useEffect, useRef, useState } from "react";

import { APIError } from "../api/client";
import { errorText } from "../api/errorMessages";
import { relativeTime } from "../lib/time";
import { Menu, MenuItem } from "../ui/Menu";
import { Popover } from "../ui/Popover";
import {
  clearSelection,
  fileURL,
  pollPage,
  reportViewing,
  setSelection,
  stopViewing,
  viewURL,
  type WorkspacePage,
  type WorkspaceVersion,
} from "./api";
import { type Blocked, type Picked, readFromFrame, type ToFrame } from "./frame/protocol";
import { Presence } from "./Presence";
import { Failed } from "./parts";
import { arrivalText, savedText } from "./words";
import styles from "./workspace.module.css";

export const pageKey = (pageId: string) => ["workspace", "page", pageId] as const;

// Load is what the frame shows: a version, the elements its change touched
// for the helper to point at, and where the reader was.
interface Load {
  version: number;
  highlight?: number[];
  scroll?: number;
}

type Selected = { picked: Picked; version: number; state: "saving" | "saved" | "failed"; error?: string };

// PageView shows one shared page in its sandboxed frame (ADR 0040), filling
// its own browser tab, with its versions, and follows new ones: the reader's
// own (an upload, or their agent's change) replace the page at once and point
// at what changed; another member's are announced over its top edge. It reads
// the page every 3 seconds while the tab can be seen. onClose is the device's
// own screen's way back to the desktop.
export function PageView({
  pageId,
  opening,
  userId,
  onGone,
  onClose,
}: {
  pageId: string;
  // opening is the version a link asked for: an agent's receipt names the
  // version it saved, shown with what that save changed marked.
  opening?: number;
  userId: string;
  onGone: () => void;
  onClose?: () => void;
}) {
  const query = useQuery({
    queryKey: pageKey(pageId),
    queryFn: ({ client, queryKey, signal }) => pollPage(pageId, client.getQueryData<WorkspacePage>(queryKey), signal),
    refetchInterval: 3_000,
    refetchIntervalInBackground: false,
  });
  const page = query.data;
  const [load, setLoad] = useState<Load>();
  const [incoming, setIncoming] = useState<WorkspaceVersion>();
  const [seen, setSeen] = useState<{ version: number; key?: string }>();
  const [generation, setGeneration] = useState(0);
  const [scrollY, setScrollY] = useState(0);
  // A newer version than the page had: the reader's own is shown at once,
  // another member's is announced. An older version the reader chose stays.
  if (page && (seen?.version !== page.latest.version || seen.key !== page.historyKey)) {
    const latest = page.latest;
    setSeen({ version: latest.version, key: page.historyKey });
    if (!seen) {
      const asked = page.versions.find((item) => item.version === opening);
      setLoad(asked ? { version: asked.version, highlight: asked.changed } : { version: latest.version });
    } else if (latest.version < seen.version || (latest.version === seen.version && seen.key && page.historyKey)) {
      // Restoring a backup can reuse the same version URL with different
      // bytes. Discard the old frame, selection and pending version notice.
      setGeneration(generation + 1);
      setIncoming(undefined);
      const retained = load && page.versions.some((v) => v.version === load.version);
      setLoad(retained ? { version: load.version, scroll: scrollY } : { version: latest.version });
      if (!retained) setScrollY(0);
    } else if (latest.version > seen.version) {
      if (latest.savedBy.id === userId) {
        setIncoming(undefined);
        setLoad({ version: latest.version, highlight: changedFrom(latest, load?.version), scroll: scrollY });
      } else {
        setIncoming(latest);
      }
    }
  }
  const missing = query.error instanceof APIError && query.error.status === 404;
  useEffect(() => {
    if (missing) onGone();
  }, [missing, onGone]);
  // The tab the member used last is "this page" to their agent, and every
  // member sees who has a page open. The tab says so when it is shown or gets
  // the focus and every minute while it can be seen, and takes it back when
  // it is hidden or closes; the service forgets a tab after three quiet
  // minutes.
  const version = load?.version;
  useEffect(() => {
    if (!version) return;
    const report = () => {
      if (!document.hidden) void reportViewing(pageId, version, document.hasFocus()).catch(() => undefined);
    };
    const shownOrHidden = () => {
      if (document.hidden) void stopViewing(true).catch(() => undefined);
      else report();
    };
    report();
    const again = setInterval(report, 60_000);
    document.addEventListener("visibilitychange", shownOrHidden);
    window.addEventListener("focus", report);
    return () => {
      clearInterval(again);
      document.removeEventListener("visibilitychange", shownOrHidden);
      window.removeEventListener("focus", report);
    };
  }, [pageId, version, generation]);
  useEffect(() => {
    // keepalive: a closing tab does not wait for the answer.
    const leave = () => void stopViewing(true).catch(() => undefined);
    window.addEventListener("pagehide", leave);
    return () => {
      window.removeEventListener("pagehide", leave);
      leave();
    };
  }, [pageId]);

  if (!page || !load) {
    if (query.isError && !missing) return <Failed error={query.error} onRetry={() => void query.refetch()} />;
    return (
      <div className={styles.wsCentered}>
        <span className="loader" role="status" aria-label="正在打开页面" />
      </div>
    );
  }

  // Another version opens where the reader was, or at what it changed; the
  // one already shown stays as it is.
  const show = (next: Load) => {
    if (next.version === page.latest.version) setIncoming(undefined);
    if (next.version !== load.version || next.highlight) setLoad({ scroll: scrollY, ...next });
  };
  return (
    <Viewer
      key={pageId + ":" + generation}
      page={page}
      userId={userId}
      load={load}
      incoming={incoming}
      onShow={show}
      onDismiss={() => setIncoming(undefined)}
      onScrolled={setScrollY}
      onClose={onClose}
    />
  );
}

function Viewer({
  page,
  userId,
  load,
  incoming,
  onShow,
  onDismiss,
  onScrolled,
  onClose,
}: {
  page: WorkspacePage;
  userId: string;
  load: Load;
  incoming?: WorkspaceVersion;
  onShow: (load: Load) => void;
  onDismiss: () => void;
  onScrolled: (y: number) => void;
  onClose?: () => void;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const src = viewURL(page.id, load.version, { highlight: load.highlight, scroll: load.scroll });
  const [ready, setReady] = useState(false);
  const [blocked, setBlocked] = useState<Blocked[]>([]);
  const [errors, setErrors] = useState<string[]>([]);
  const [picking, setPicking] = useState(false);
  // armed is whether the frame was asked to pick: the page's own scripts can
  // post "picked" too, and each one accepted costs the frame a picture.
  const armed = useRef(false);
  const [selected, setSelected] = useState<Selected>();
  // closedOld is the older version whose notice the member closed.
  const [closedOld, setClosedOld] = useState<number>();
  // shot is the picture the frame took of what the member picked.
  const [shot, setShot] = useState<string>();
  const capture = useRef<{ id: number; selection: Selected }>(undefined);
  const captures = useRef(0);

  const post = useCallback((message: ToFrame) => {
    // The frame's origin is opaque: only "*" reaches it.
    frame.current?.contentWindow?.postMessage(message, "*");
  }, []);
  const pick = useCallback(
    (on: boolean) => {
      armed.current = on;
      setPicking(on);
      post({ type: "anas:pick", on });
    },
    [post],
  );

  // A new frame starts afresh.
  const [shownSrc, setShownSrc] = useState(src);
  if (shownSrc !== src) {
    setShownSrc(src);
    setReady(false);
    setBlocked([]);
    setErrors([]);
    setPicking(false);
  }

  const remember = useCallback(
    async (selection: Selected, image?: string) => {
      try {
        await setSelection({ pageId: page.id, version: selection.version, ...selection.picked, image });
        setSelected((current) => (current === selection ? { ...selection, state: "saved" } : current));
      } catch (error) {
        setSelected((current) =>
          current === selection ? { ...selection, state: "failed", error: errorText(error, "workspace") } : current,
        );
      }
    },
    [page.id],
  );

  useEffect(() => {
    const receive = (event: MessageEvent) => {
      // Only this page's frame, whose origin is opaque, speaks here.
      if (!frame.current || event.source !== frame.current.contentWindow || event.origin !== "null") return;
      const message = readFromFrame(event.data);
      if (!message) return;
      switch (message.type) {
        case "anas:ready":
          // A new frame, not picking.
          armed.current = false;
          setReady(true);
          setBlocked((current) => merge(current, message.blocked));
          break;
        case "anas:blocked":
          setBlocked((current) => merge(current, [message]));
          break;
        case "anas:error":
          setErrors((current) =>
            current.includes(message.message) ? current : [...current, message.message].slice(-5),
          );
          break;
        case "anas:picked": {
          // One element each time the member asks to pick.
          if (!armed.current) break;
          pick(false);
          const { type: _, ...picked } = message;
          const selection: Selected = { picked, version: load.version, state: "saving" };
          setSelected(selection);
          setShot(undefined);
          // A picture of the element and what is around it.
          const id = ++captures.current;
          capture.current = { id, selection };
          const { x, y, w, h } = picked.rect;
          post({ type: "anas:capture", id, rect: { x: x - 48, y: y - 48, w: w + 96, h: h + 96 } });
          break;
        }
        case "anas:captured":
          if (capture.current?.id === message.id) {
            const { selection } = capture.current;
            capture.current = undefined;
            setShot(message.image);
            void remember(selection, message.image);
          }
          break;
        case "anas:scrolled":
          onScrolled(message.y);
          break;
      }
    };
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, [load.version, onScrolled, pick, post, remember]);

  const unselect = () => {
    setSelected(undefined);
    setShot(undefined);
    capture.current = undefined;
    post({ type: "anas:clear" });
    void clearSelection().catch(() => undefined);
  };

  const current = page.versions.find((item) => item.version === load.version);
  // stale is the older version the member chose to look at.
  const stale = current && load.version !== page.latest.version ? current : undefined;
  return (
    <section className={styles.wsViewer} aria-label={page.title}>
      <header className={styles.wsBar}>
        <span className={styles.wsBarMark} aria-hidden="true">
          <FileCode2 size={16} />
        </span>
        <h1 className={styles.wsTitle} title={page.title}>
          {page.title}
        </h1>
        <VersionMenu page={page} version={load.version} onPick={(version) => onShow({ version })} />
        <span className={styles.wsBarSpace} />
        {/* What the page could not do and who else is here: a row of its own on a phone, gone when empty. */}
        <span className={styles.wsBarStatus}>
          {blocked.length > 0 && (
            <Issue icon={<Globe size={14} aria-hidden="true" />} label={`${blocked.length} 项外网资源未加载`}>
              {blocked.map((item) => (
                <li key={item.uri}>{item.uri}</li>
              ))}
            </Issue>
          )}
          {errors.length > 0 && (
            <Issue icon={<TriangleAlert size={14} aria-hidden="true" />} label="页面脚本出错">
              {errors.map((message) => (
                <li key={message}>{message}</li>
              ))}
            </Issue>
          )}
          <Presence presence={page.presence} userId={userId} latest={page.latest.version} />
        </span>
        <button
          type="button"
          className={`${styles.wsButton} ${picking ? styles.on : ""}`}
          aria-pressed={picking}
          disabled={!ready}
          onClick={() => pick(!picking)}
        >
          <Crosshair size={15} aria-hidden="true" />
          选取
        </button>
        <a
          className={styles.wsIconButton}
          href={fileURL(page.id, load.version)}
          download
          aria-label="导出"
          title={`导出 v${load.version}`}
        >
          <Download size={16} aria-hidden="true" />
        </a>
        {onClose && (
          // The device's own screen is touched, and this is its only way back: a button with its word.
          <button type="button" className={styles.wsButton} onClick={onClose}>
            <X size={15} aria-hidden="true" />
            关闭
          </button>
        )}
      </header>
      <div className={`${styles.wsStage} ${picking ? styles.picking : ""}`}>
        {!ready && <div className={styles.wsProgress} role="progressbar" aria-label="正在载入页面" />}
        <iframe
          key={src}
          ref={frame}
          className={styles.wsFrame}
          src={src}
          title={`页面：${page.title}`}
          // An origin of its own: no cookies, no desktop, no network (ADR 0040).
          sandbox="allow-scripts"
        />
        {/* What the member is told floats over the page's top edge, so the page keeps its place;
            while they pick, only the hint does, so that nothing covers what they may pick. */}
        <div className={styles.wsFloats}>
          {picking && <div className={styles.wsPickHint}>点页面里的元素选中它</div>}
          {incoming && !picking && (
            <div className={`${styles.wsFloat} ${styles.news}`} role="status">
              <span title={arrivalText(incoming)}>{arrivalText(incoming)}</span>
              {/* Shown when asked, it points at what it changed, as the reader's own version does (changedFrom). */}
              <button
                type="button"
                className={styles.wsLink}
                onClick={() => onShow({ version: incoming.version, highlight: changedFrom(incoming, load.version) })}
              >
                查看
              </button>
              <button type="button" className={styles.wsNoticeClose} aria-label="关闭提示" onClick={onDismiss}>
                <X size={14} />
              </button>
            </div>
          )}
          {/* Closed, the version in the bar still says 旧版本. */}
          {stale && stale.version !== closedOld && !incoming && !picking && (
            <div className={`${styles.wsFloat} ${styles.old}`}>
              <span>
                正在看 v{stale.version}（{savedText(stale)}，{relativeTime(stale.savedAt)}），最新是 v
                {page.latest.version}
              </span>
              <button type="button" className={styles.wsLink} onClick={() => onShow({ version: page.latest.version })}>
                看最新
              </button>
              <button
                type="button"
                className={styles.wsNoticeClose}
                aria-label="关闭提示"
                onClick={() => setClosedOld(stale.version)}
              >
                <X size={14} />
              </button>
            </div>
          )}
        </div>
        {selected && (
          <div className={styles.wsSelection} role="status">
            <span className={styles.wsSelectionShot}>
              {shot ? <img src={shot} alt="" /> : <Crosshair size={16} aria-hidden="true" />}
            </span>
            <span className={styles.wsSelectionText}>
              <span className={styles.wsSelectionWhat}>
                已选中 <code>{selected.picked.tag}</code>
                {selected.picked.text && <> “{selected.picked.text.slice(0, 40)}”</>}
                {selected.version !== load.version && <>（v{selected.version}）</>}
              </span>
              <span className={`${styles.wsSelectionState} ${selected.state === "failed" ? styles.failed : ""}`}>
                {selected.state === "saving" && "正在记下…"}
                {selected.state === "saved" && (
                  <>
                    <Check size={13} aria-hidden="true" />
                    你的 agent 能读到它
                  </>
                )}
                {selected.state === "failed" && `没能记下：${selected.error}`}
              </span>
            </span>
            <button type="button" className={styles.wsNoticeClose} aria-label="清除选中" onClick={unselect}>
              <X size={14} />
            </button>
          </div>
        )}
      </div>
    </section>
  );
}

// Issue is something the page could not do, as a mark in the bar that opens
// the list: outside resources the sandbox kept out, scripts that failed.
function Issue({ icon, label, children }: { icon: ReactNode; label: string; children: ReactNode }) {
  return (
    <Popover
      label={label}
      triggerClassName={styles.wsIssue}
      className={styles.wsIssues}
      align="end"
      trigger={
        <>
          {icon}
          <span>{label}</span>
        </>
      }
    >
      <h2>{label}</h2>
      <ul>{children}</ul>
    </Popover>
  );
}

// VersionMenu lists the page's versions as stops on a line, newest first,
// and opens one.
function VersionMenu({
  page,
  version,
  onPick,
}: {
  page: WorkspacePage;
  version: number;
  onPick: (version: number) => void;
}) {
  const latest = version === page.latest.version;
  return (
    <Menu
      label={`版本：v${version}`}
      triggerClassName={`${styles.wsVersionPick} ${latest ? "" : styles.old}`}
      className={styles.wsVersions}
      trigger={
        <>
          <b>v{version}</b>
          <span>{latest ? "最新" : "旧版本"}</span>
          <ChevronDown size={14} aria-hidden="true" />
        </>
      }
    >
      {page.versions.map((item) => (
        <MenuItem
          key={item.version}
          className={styles.wsVersion}
          current={item.version === version}
          onSelect={() => onPick(item.version)}
        >
          <span className={styles.wsVersionStop} aria-hidden="true" />
          <span className={styles.wsVersionBody}>
            <span className={styles.wsVersionHead}>
              <b>v{item.version}</b>
              <span className={styles.wsVersionWho}>{savedText(item)}</span>
              <time dateTime={item.savedAt}>{relativeTime(item.savedAt)}</time>
            </span>
            {item.note && <span className={styles.wsVersionNote}>{item.note}</span>}
          </span>
        </MenuItem>
      ))}
    </Menu>
  );
}

// changedFrom is what to point at when version replaces the one shown: the
// elements its save changed, which are the whole change only from the version
// just before it. Over several versions it points at none, rather than at
// the last save's part as if it were all.
function changedFrom(version: WorkspaceVersion, shown: number | undefined): number[] | undefined {
  return shown === version.version - 1 ? version.changed : undefined;
}

// merge adds the addresses not listed yet. An address counts once whatever
// kept it out: taking the picture of a picked element fetches the page's
// images again, which the sandbox refuses under another directive.
function merge(current: Blocked[], more: Blocked[]): Blocked[] {
  const next = [...current];
  for (const item of more) {
    if (!next.some((seen) => seen.uri === item.uri)) next.push(item);
  }
  return next.slice(0, 50);
}
