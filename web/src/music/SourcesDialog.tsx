import { QueryClient, useQuery } from "@tanstack/react-query";
import { ArrowLeft, Check, ChevronRight, Folder, FolderPlus, HardDrive, Loader2, Users, X } from "lucide-react";
import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";

import { APIError } from "../api/client";
import { errorText } from "../api/errorMessages";
import type { FileEntry, Space } from "../api.generated";
import { listSpaces } from "../files/api";
import { foldersOnly, usePickerEntries } from "../files/usePickerEntries";
import { composing } from "../lib/keys";
import { spaceLabel } from "../lib/spaces";
import feedbackStyles from "../ui/feedback.module.css";
import type { MusicSources } from "./api";
import styles from "./music.module.css";

interface Chosen {
  spaceId: string;
  spaceKind: "private" | "shared";
  folderId?: string;
  path: string;
}

interface Props {
  sources: MusicSources;
  onSave: (custom: boolean, items: Chosen[]) => Promise<void>;
  onObserve: () => Promise<MusicSources | undefined>;
  // The music window's session check: false once a sign-out was observed.
  sessionActive: () => boolean;
  onClose: () => void;
}

// SourcesDialog chooses the music folders: by default the whole personal
// space and the shared space, or only the folders the member picks.
export function sameMusicSources(
  previous: { custom: boolean; items: Chosen[] },
  next: { custom: boolean; items: Chosen[] },
) {
  return (
    previous.custom === next.custom &&
    (!next.custom ||
      (previous.items.length === next.items.length &&
        previous.items.every(
          (item, index) =>
            item.spaceId === next.items[index]?.spaceId &&
            (item.folderId ?? "") === (next.items[index]?.folderId ?? ""),
        )))
  );
}

export function SourcesDialog({ sources, onSave, onObserve, sessionActive, onClose }: Props) {
  const [custom, setCustom] = useState(sources.custom);
  const [chosen, setChosen] = useState<Chosen[]>(sources.custom ? sources.items : []);
  const [picking, setPicking] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [unknown, setUnknown] = useState(false);
  const editor = useRef<HTMLDivElement>(null);
  const add = useRef<HTMLButtonElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const wasPicking = useRef(false);

  useLayoutEffect(() => {
    const opener = document.activeElement;
    const layer = editor.current;
    layer?.focus({ preventScroll: true });
    return () => {
      const focused = document.activeElement;
      if (
        opener instanceof HTMLElement &&
        opener.isConnected &&
        (focused === document.body || layer?.contains(focused))
      )
        opener.focus({ preventScroll: true });
    };
  }, []);
  useLayoutEffect(() => {
    const focused = document.activeElement;
    if (focused === document.body || editor.current?.contains(focused)) {
      if (picking) back.current?.focus({ preventScroll: true });
      else if (wasPicking.current) add.current?.focus({ preventScroll: true });
    }
    wasPicking.current = picking;
  }, [picking]);
  useEffect(() => {
    const layer = editor.current;
    // Listen on this editor only; another desktop window owns its own keys.
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || composing(event)) return;
      event.preventDefault();
      event.stopPropagation();
      if (saving) return;
      if (picking) setPicking(false);
      else onClose();
    };
    layer?.addEventListener("keydown", escape);
    return () => layer?.removeEventListener("keydown", escape);
  }, [onClose, picking, saving]);
  const save = async () => {
    if (!sessionActive()) return;
    setSaving(true);
    setError("");
    try {
      await onSave(custom, custom ? chosen : []);
    } catch (caught) {
      if (
        caught instanceof APIError &&
        (caught.status === 0 || caught.status === 408 || caught.status >= 500 || caught.code === "malformed_response")
      ) {
        setUnknown(true);
        setError("无法确认保存结果。可以读取当前设置。");
      } else {
        setError(errorText(caught, "music"));
      }
      setSaving(false);
    }
  };
  const observe = async () => {
    setSaving(true);
    try {
      const current = await onObserve();
      if (current) {
        setError(
          sameMusicSources({ custom, items: chosen }, current)
            ? "当前设置与草稿一致。无法确认上一次保存结果。"
            : "当前设置与草稿不同。无法确认上一次保存结果。",
        );
      }
    } catch {
      setError("暂未读取到当前设置，可以再读取一次。");
    } finally {
      setSaving(false);
    }
  };
  if (!sessionActive()) return null;
  return (
    <div
      className={feedbackStyles.phDialogBackdrop}
      onPointerDown={(event) => {
        if (event.target === event.currentTarget && !saving) onClose();
      }}
    >
      <div
        ref={editor}
        className={`${feedbackStyles.phDialog} ${styles.muSources}`}
        role="dialog"
        aria-modal="true"
        aria-label="音乐文件夹"
        tabIndex={-1}
      >
        <header>
          <h3>音乐文件夹</h3>
          <small>音乐库只整理这些位置里的音乐。文件留在原处，不会被复制或移动。</small>
          <button
            type="button"
            className={feedbackStyles.phDialogClose}
            aria-label="关闭"
            disabled={saving}
            onClick={onClose}
          >
            <X />
          </button>
        </header>
        {picking ? (
          <FolderPicker
            sessionActive={sessionActive}
            back={back}
            onCancel={() => setPicking(false)}
            onPick={(item) => {
              setChosen((current) => {
                // The path is a display label; renaming a folder does not change its source identity.
                const matches = (other: Chosen) =>
                  other.spaceId === item.spaceId && (other.folderId ?? "") === (item.folderId ?? "");
                const first = current.findIndex(matches);
                if (first === -1) return [...current, item];
                return current.flatMap((other, index) => (index === first ? [item] : matches(other) ? [] : [other]));
              });
              setPicking(false);
            }}
          />
        ) : (
          <>
            <div className={styles.muSourceModes} role="radiogroup" aria-label="音乐来源">
              <button
                type="button"
                role="radio"
                aria-checked={!custom}
                className={!custom ? styles.active : ""}
                disabled={saving}
                onClick={() => setCustom(false)}
              >
                <span className={styles.muRadio} />
                <span>
                  <strong>个人空间和共享空间</strong>
                  <small>自动整理两个空间里的全部音乐（推荐）</small>
                </span>
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={custom}
                className={custom ? styles.active : ""}
                disabled={saving}
                onClick={() => setCustom(true)}
              >
                <span className={styles.muRadio} />
                <span>
                  <strong>只整理指定的文件夹</strong>
                  <small>适合把有声书、录音等和音乐分开</small>
                </span>
              </button>
            </div>
            {custom && (
              <div className={styles.muSourceList}>
                {chosen.map((item, index) => (
                  <div key={JSON.stringify([item.spaceId, item.folderId ?? "", index])} className={styles.muSource}>
                    {item.spaceKind === "shared" ? <Users /> : <HardDrive />}
                    <span>
                      <strong>{item.path ? item.path.split("/").at(-1) : spaceLabel({ kind: item.spaceKind })}</strong>
                      <small>
                        {spaceLabel({ kind: item.spaceKind })}
                        {item.path ? ` / ${item.path}` : ""}
                      </small>
                    </span>
                    <button
                      type="button"
                      className={`${styles.muIconButton} ${styles.small}`}
                      disabled={saving}
                      aria-label="移除文件夹"
                      onClick={() => setChosen((current) => current.filter((other) => other !== item))}
                    >
                      <X />
                    </button>
                  </div>
                ))}
                {!chosen.length && <p className={styles.muSourceEmpty}>还没有选择文件夹</p>}
                <button
                  ref={add}
                  type="button"
                  className={styles.muSourceAdd}
                  disabled={saving}
                  onClick={() => setPicking(true)}
                >
                  <FolderPlus />
                  添加文件夹
                </button>
              </div>
            )}
            {unknown && (
              <button type="button" disabled={saving} onClick={() => void observe()}>
                读取当前设置
              </button>
            )}
            {error && <p className={styles.muFormError}>{error}</p>}
            <div className={`${styles.phDialogActions} ${feedbackStyles.phDialogActions}`}>
              <button type="button" disabled={saving} onClick={onClose}>
                取消
              </button>
              <button
                type="button"
                className="primary"
                disabled={saving || unknown || (custom && !chosen.length)}
                onClick={() => void save()}
              >
                {saving ? "正在保存…" : "保存并重新整理"}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

// FolderPicker browses the member's own spaces for a folder.
function FolderPicker({
  onPick,
  onCancel,
  sessionActive,
  back,
}: {
  onPick: (item: Chosen) => void;
  onCancel: () => void;
  sessionActive: () => boolean;
  back: RefObject<HTMLButtonElement | null>;
}) {
  const [client] = useState(() => new QueryClient());
  const [space, setSpace] = useState<Space>();
  const [trail, setTrail] = useState<FileEntry[]>([]);
  const active = sessionActive();
  const spacesRead = useQuery(
    {
      queryKey: ["music", "source-picker", "spaces"],
      queryFn: ({ signal }) => listSpaces(signal),
      enabled: active,
      select: (items) => items.filter((item) => !item.viewing),
      gcTime: 0,
      networkMode: "always",
      retry: false,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
    },
    client,
  );
  const parent = trail.at(-1);
  const parentId = parent?.id ?? "";
  const foldersRead = usePickerEntries(active ? (space?.id ?? "") : "", parentId, foldersOnly);
  if (!active) return null;
  const read = space ? foldersRead : spacesRead;
  const wrongScope = foldersRead.data?.some((item) => item.spaceId !== space?.id || (item.parentId ?? "") !== parentId);
  const unavailable = read.isError || wrongScope;
  const restricted = read.error instanceof APIError && (read.error.status === 401 || read.error.status === 403);
  const subject = space ? "文件夹" : "空间";
  const path = trail.map((entry) => entry.name).join("/");
  return (
    <div className={styles.muPicker}>
      <div className={styles.muPickerBar}>
        <button
          type="button"
          className={`${styles.muIconButton} ${styles.small}`}
          aria-label="返回"
          ref={back}
          onClick={() => {
            if (trail.length) setTrail(trail.slice(0, -1));
            else if (space) setSpace(undefined);
            else onCancel();
          }}
        >
          <ArrowLeft />
        </button>
        <span>{space && !restricted ? `${spaceLabel(space)}${path ? ` / ${path}` : ""}` : "选择位置"}</span>
      </div>
      <div className={styles.muPickerList}>
        {!space &&
          !unavailable &&
          (spacesRead.data ?? []).map((item) => (
            <button key={item.id} type="button" onClick={() => setSpace(item)}>
              {item.kind === "shared" ? <Users /> : <HardDrive />}
              <span>{spaceLabel(item)}</span>
              <ChevronRight />
            </button>
          ))}
        {(read.isFetching || (!read.data && !unavailable)) && (
          <p className={styles.muPickerNote}>
            <Loader2 className={styles.spin} />
            正在读取…
          </p>
        )}
        {space &&
          !unavailable &&
          foldersRead.data?.map((entry) => (
            <button key={entry.id} type="button" onClick={() => setTrail([...trail, entry])}>
              <Folder />
              <span>{entry.name}</span>
              <ChevronRight />
            </button>
          ))}
        {space && !unavailable && foldersRead.data?.length === 0 && (
          <p className={styles.muPickerNote}>这里没有子文件夹</p>
        )}
        {unavailable && !read.isFetching && (
          <div>
            <p className={styles.muFormError} role="status">
              无法读取{subject}
            </p>
            <button
              type="button"
              onClick={() => {
                if (sessionActive()) void read.refetch({ cancelRefetch: false });
              }}
            >
              重试读取{subject}
            </button>
          </div>
        )}
      </div>
      <div className={`${styles.phDialogActions} ${feedbackStyles.phDialogActions}`}>
        <button type="button" onClick={onCancel}>
          取消
        </button>
        <button
          type="button"
          className="primary"
          disabled={!space || !foldersRead.data || unavailable}
          onClick={() =>
            space && sessionActive() && onPick({ spaceId: space.id, spaceKind: space.kind, folderId: parent?.id, path })
          }
        >
          <Check />
          {restricted
            ? "选择"
            : trail.length
              ? `选择“${parent!.name}”`
              : space
                ? `选择整个${spaceLabel(space)}`
                : "选择"}
        </button>
      </div>
    </div>
  );
}
