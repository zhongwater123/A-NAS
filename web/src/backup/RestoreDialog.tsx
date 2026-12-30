import { ArchiveRestore, ChevronRight, CornerLeftUp, Folder, FolderOpen, MapPin, Trash2 } from "lucide-react";
import { FormEvent, useEffect, useEffectEvent, useId, useRef, useState } from "react";

import { APIError } from "../api/client";
import type { FileEntry, Space } from "../api.generated";
import { listEntries } from "../files/api";
import { foldersOnly, usePickerEntries } from "../files/usePickerEntries";
import { spaceLabel } from "../lib/spaces";
import { Dialog, EntryIcon, Spinner } from "../ui/workspace";
import workspaceStyles from "../ui/workspace.module.css";
import { messageOf, refused } from "./api";
import styles from "./backup.module.css";
import { formatDateTime, restoredName } from "./format";
import { RestoreUnconfirmed, restoreCopy } from "./restoreCopy";

export interface RestoreRequest {
  space: Space;
  snapshot: { id: string; name: string; createdAt: string };
  entry: { id: string; name: string; kind: "file" | "directory" };
  // Folder names from the snapshot's root down to the entry's own folder.
  folders: string[];
  // whole restores everything the snapshot holds into a new folder named
  // entry.name; entry.id is then empty.
  whole?: boolean;
  // name is the name the dialog starts with, when not the entry's own.
  name?: string;
  // inTrash says the recycle bin holds an item deleted from the same path,
  // with the content it had when it was deleted.
  inTrash?: boolean;
}

export interface Crumb {
  id: string;
  name: string;
}

export type RestoreAttempt = { name: string; location: string; folders: Crumb[]; failure?: string };

export function restoreReviewText({ name, location, failure }: RestoreAttempt) {
  const target = `“${name}”到 ${location}`;
  return failure
    ? `恢复${target}未完成：${failure}。已恢复的部分保留在目标位置，请先核对目标文件夹。`
    : `未收到有效回执，无法确认${target}是否已完整恢复。请先在文件管理中核对目标文件夹，再决定是否重新发起恢复。`;
}

// The folder's names in the way the server compares them: letter case aside,
// as SMB clients cannot tell such names apart.
const nameKey = (name: string) => name.trim().toLowerCase();

// After this long a restore offers to continue in the background.
const backgroundAfter = 1200;

export function RestoreDialog({
  request,
  onClose,
  onBackground,
  onRestored,
  onFailed,
  onReview,
  onCheckTarget,
  onOpenTrash,
}: {
  request: RestoreRequest;
  onClose: () => void;
  onRestored: (entry: FileEntry, location: string, folders: Crumb[]) => void;
  // Given by a window that goes on reporting a restore once its dialog is
  // hidden: onFailed or onReview then says how it ended.
  onBackground?: () => void;
  onFailed?: (message: string) => void;
  onReview?: (attempt: RestoreAttempt) => void;
  onCheckTarget?: (folders: Crumb[]) => void;
  onOpenTrash?: () => void;
}) {
  const { space, snapshot, entry } = request;
  // 备份中心 and 文件管理 can each have one of these dialogs open.
  const formId = useId();
  const initialName = request.name ?? entry.name;
  const [target, setTarget] = useState<Crumb[]>();
  const [lookupAttempt, setLookupAttempt] = useState(0);
  const [lookupFailure, setLookupFailure] = useState<{ trail: Crumb[]; message: string }>();
  const [missing, setMissing] = useState("");
  const [original, setOriginal] = useState(false);
  const [picking, setPicking] = useState(false);
  const [name, setName] = useState(initialName);
  // The names in the target folder, so a clash shows before restoring.
  const [taken, setTaken] = useState<Set<string>>();
  const [listingError, setListingError] = useState("");
  // The name the dialog put in place of a taken one, while it is unchanged.
  const [suggested, setSuggested] = useState("");
  const [busy, setBusy] = useState(false);
  const [slow, setSlow] = useState(false);
  const [hidden, setHidden] = useState(false);
  const [error, setError] = useState("");
  const [conflict, setConflict] = useState(false);
  const [review, setReview] = useState<RestoreAttempt>();
  const phase = useRef<"ready" | "sending" | "settled">("ready");
  const hiddenRef = useRef(false);

  // Start where the entry used to be: the deepest folder of its original
  // path that still exists in the space.
  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      const trail: Crumb[] = [];
      let lost = "";
      try {
        for (const folder of request.folders) {
          const items = await listEntries(space.id, trail.at(-1)?.id ?? "", controller.signal);
          const match = items.find((item) => item.kind === "directory" && item.name === folder);
          if (!match) {
            lost = folder;
            break;
          }
          trail.push({ id: match.id, name: match.name });
        }
      } catch (caught) {
        // A failed read does not mean the next folder is absent.
        if (!controller.signal.aborted) setLookupFailure({ trail, message: messageOf(caught) });
        return;
      }
      if (controller.signal.aborted) return;
      setTarget(trail);
      setMissing(lost);
      setOriginal(!lost);
    })();
    return () => {
      controller.abort();
    };
  }, [request.folders, space.id, lookupAttempt]);

  // When the target already holds the name, the dialog suggests a new one
  // instead of letting the restore fail; back where the name is free, it
  // returns to the original.
  const [listedFor, setListedFor] = useState({ target, spaceId: space.id, initialName, kind: entry.kind });
  if (
    listedFor.target !== target ||
    listedFor.spaceId !== space.id ||
    listedFor.initialName !== initialName ||
    listedFor.kind !== entry.kind
  ) {
    setListedFor({ target, spaceId: space.id, initialName, kind: entry.kind });
    setTaken(undefined);
    setListingError("");
  }
  // The name is read as it is when the listing returns.
  const suggestFor = useEffectEvent((names: Set<string>) => {
    if (name === initialName && names.has(nameKey(initialName))) {
      const next = restoredName(initialName, entry.kind);
      setName(next);
      setSuggested(next);
    } else if (suggested && name === suggested && !names.has(nameKey(initialName))) {
      setName(initialName);
      setSuggested("");
    }
  });
  useEffect(() => {
    if (!target) return;
    const controller = new AbortController();
    listEntries(space.id, target.at(-1)?.id ?? "", controller.signal)
      .then((items) => {
        if (controller.signal.aborted) return;
        const names = new Set(items.map((item) => nameKey(item.name)));
        setTaken(names);
        suggestFor(names);
      })
      .catch((caught) => {
        if (!controller.signal.aborted) setListingError(messageOf(caught));
      });
    return () => {
      controller.abort();
    };
  }, [target, space.id, initialName, entry.kind]);

  const location = [spaceLabel(space), ...(target ?? []).map((crumb) => crumb.name)].join(" / ");
  const clash = !busy && name.trim() !== "" && Boolean(taken?.has(nameKey(name)));
  const alternative = restoredName(name.trim() || initialName, entry.kind);

  useEffect(() => {
    if (!busy || hidden) return;
    const timer = window.setTimeout(() => setSlow(true), backgroundAfter);
    return () => window.clearTimeout(timer);
  }, [busy, hidden]);

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    if (picking || !target || !taken || phase.current !== "ready" || clash) return;
    const finalName = name.trim();
    if (!finalName) return;
    phase.current = "sending";
    setBusy(true);
    setError("");
    setConflict(false);
    const attempted = { name: finalName, location, folders: target };
    try {
      const restored = await restoreCopy(
        { snapshotId: snapshot.id, entryId: request.whole ? undefined : entry.id },
        { spaceId: space.id, parentId: target.at(-1)?.id ?? "", name: finalName, kind: entry.kind },
      );
      phase.current = "settled";
      onRestored(restored, location, target);
    } catch (caught) {
      const code = caught instanceof APIError ? caught.code : "";
      // A recursive restore can report errors from a child after creating
      // the new folder. Only a denied write gate or an invalid new name
      // (which the child keeps instead of choosing) is known to be refused.
      const partial = entry.kind === "directory" && !refused(caught) && code !== "name_not_portable";
      if (caught instanceof RestoreUnconfirmed || partial) {
        phase.current = "settled";
        const review =
          caught instanceof RestoreUnconfirmed
            ? attempted
            : { ...attempted, failure: code === "name_conflict" ? "遇到同名项目" : messageOf(caught) };
        if (hiddenRef.current) onReview?.(review);
        else setReview(review);
        return;
      }
      const nameConflict = code === "name_conflict";
      const message = nameConflict ? `“${location}”中已有名为“${finalName}”的项目。` : messageOf(caught);
      if (hiddenRef.current) {
        onFailed?.(`恢复“${finalName}”失败：${message}`);
        return;
      }
      setConflict(nameConflict);
      setError(message);
    } finally {
      if (phase.current === "sending") phase.current = "ready";
      setBusy(false);
      setSlow(false);
    }
  };

  const toBackground = () => {
    if (phase.current !== "sending") return;
    hiddenRef.current = true;
    setHidden(true);
    onBackground?.();
  };

  if (hidden) return null;
  if (review) {
    return (
      <Dialog
        key="review"
        title={review.failure ? "恢复未完成" : "恢复结果未确认"}
        icon={<ArchiveRestore />}
        onClose={onClose}
        footer={
          <>
            {onCheckTarget && (
              <button
                type="button"
                className={workspaceStyles.bkSecondary}
                onClick={() => onCheckTarget(review.folders)}
              >
                核对目标文件夹
              </button>
            )}
            <button type="button" className={workspaceStyles.bkSecondary} onClick={onClose}>
              完成
            </button>
          </>
        }
      >
        <p className={workspaceStyles.bkDialogText} role="alert">
          {restoreReviewText(review)}
        </p>
      </Dialog>
    );
  }
  return (
    <Dialog
      title={request.whole ? "恢复整份快照" : `恢复${entry.kind === "directory" ? "文件夹" : "文件"}`}
      icon={<ArchiveRestore />}
      busy={busy}
      onClose={onClose}
      footer={
        <>
          {busy && slow && onBackground ? (
            <button type="button" className={workspaceStyles.bkSecondary} onClick={toBackground}>
              在后台继续
            </button>
          ) : (
            <button type="button" className={workspaceStyles.bkSecondary} disabled={busy} onClick={onClose}>
              取消
            </button>
          )}
          <button
            type="submit"
            form={formId}
            className={workspaceStyles.bkPrimary}
            disabled={picking || !target || !taken || busy || !name.trim() || clash}
          >
            {busy ? (
              <>
                <Spinner small />
                正在恢复…
              </>
            ) : (
              "恢复"
            )}
          </button>
        </>
      }
    >
      <form id={formId} className="bk-restore" onSubmit={(event) => void submit(event)}>
        {request.inTrash && (
          <div className={styles.bkTrashHint}>
            <Trash2 />
            <span>
              回收站里还有它，那里是删除前最后的样子；快照里的是 {formatDateTime(snapshot.createdAt)} 的样子。
            </span>
            {onOpenTrash && (
              <button
                type="button"
                className={`${styles.bkLink} ${workspaceStyles.bkLink}`}
                disabled={busy}
                onClick={() => {
                  onOpenTrash();
                  onClose();
                }}
              >
                去回收站还原
              </button>
            )}
          </div>
        )}
        <div className={workspaceStyles.bkRestoreSource}>
          <EntryIcon kind={entry.kind} />
          <div>
            <strong>{request.whole ? `快照“${snapshot.name}”的全部文件` : entry.name}</strong>
            <small>
              {request.whole ? (
                formatDateTime(snapshot.createdAt)
              ) : (
                <>
                  来自快照“{snapshot.name}” · {formatDateTime(snapshot.createdAt)}
                </>
              )}
            </small>
          </div>
        </div>

        <div className={workspaceStyles.bkField}>
          <span className={workspaceStyles.bkFieldLabel}>恢复到</span>
          <div className={`${workspaceStyles.bkLocation}${picking ? ` ${workspaceStyles.open}` : ""}`}>
            <MapPin />
            <span className={workspaceStyles.bkLocationPath} title={target ? location : undefined}>
              {target ? location : lookupFailure ? "尚未选择位置" : "正在查找原位置…"}
            </span>
            {original && target && !request.whole && (
              <span className={`${styles.bkBadge} ${workspaceStyles.bkBadge} ${workspaceStyles.neutral}`}>原位置</span>
            )}
            <button
              type="button"
              className={`${styles.bkLink} ${workspaceStyles.bkLink}`}
              disabled={(!target && !lookupFailure) || busy}
              onClick={() => setPicking((value) => !value)}
            >
              {picking ? "收起" : lookupFailure ? "选择位置" : "更改"}
            </button>
          </div>
          {target && listingError && (
            <div className={workspaceStyles.bkInlineError} role="alert">
              <span>无法读取恢复位置。{listingError}</span>
              <button type="button" className={styles.bkLink} onClick={() => setTarget([...target])}>
                重试读取
              </button>
            </div>
          )}
          {lookupFailure && (
            <div className={workspaceStyles.bkInlineError} role="alert">
              <span>无法查找原位置：{lookupFailure.message}</span>
              <button
                type="button"
                className={`${styles.bkLink} ${workspaceStyles.bkLink}`}
                onClick={() => {
                  setPicking(false);
                  setLookupFailure(undefined);
                  setLookupAttempt((count) => count + 1);
                }}
              >
                重试查找
              </button>
            </div>
          )}
          {missing && !picking && (
            <small className={workspaceStyles.bkFieldHint}>
              原文件夹“{missing}”已不在空间中，将恢复到它还在的上一级。
            </small>
          )}
          {picking && (target || lookupFailure) && (
            <FolderPicker
              space={space}
              start={target ?? lookupFailure?.trail ?? []}
              onPick={(trail) => {
                setTarget(trail);
                setOriginal(false);
                setLookupFailure(undefined);
                setMissing("");
                setPicking(false);
              }}
            />
          )}
        </div>

        <label className={workspaceStyles.bkField}>
          <span className={workspaceStyles.bkFieldLabel}>{request.whole ? "新文件夹名称" : "名称"}</span>
          <input
            data-autofocus
            value={name}
            disabled={busy}
            onChange={(event) => {
              setName(event.target.value);
              setSuggested("");
              setConflict(false);
              setError("");
            }}
            aria-label="恢复后的名称"
          />
          {suggested && name === suggested && (
            <small className={styles.bkFieldNote}>
              {original ? "原位置" : "这里"}已有“{initialName}”，所以换了个名字另存一份，不会覆盖它。
              {original &&
                entry.kind === "file" &&
                !request.whole &&
                "想直接换回旧版本，可在文件管理中右键这个文件，选“历史版本”。"}
            </small>
          )}
        </label>

        {(clash || error) && (
          <div className={workspaceStyles.bkInlineError} role="alert">
            <span>{clash ? `“${location}”中已有名为“${name.trim()}”的项目。` : error}</span>
            {(clash || conflict) && (
              <button
                type="button"
                className={`${styles.bkLink} ${workspaceStyles.bkLink}`}
                onClick={() => {
                  setName(alternative);
                  setSuggested("");
                  setConflict(false);
                  setError("");
                }}
              >
                改用“{alternative}”
              </button>
            )}
          </div>
        )}
        <p className={workspaceStyles.bkFine}>
          {request.whole
            ? "快照里的全部文件会复制到这个新文件夹中。"
            : entry.kind === "directory"
              ? "文件夹里的全部内容会一起恢复。"
              : ""}
          恢复会复制出新的项目，不会覆盖或改动空间中现有的文件。
        </p>
      </form>
    </Dialog>
  );
}

// FolderPicker browses the folders of the live space to choose a target.
function FolderPicker({ space, start, onPick }: { space: Space; start: Crumb[]; onPick: (trail: Crumb[]) => void }) {
  const [trail, setTrail] = useState<Crumb[]>(start);
  const parentId = trail.at(-1)?.id ?? "";
  const listing = usePickerEntries(space.id, parentId, foldersOnly);
  const ready = listing.isSuccess && !listing.isFetching;
  const folders = ready ? listing.data : undefined;
  const unusable = listing.error instanceof APIError && [401, 403, 404].includes(listing.error.status);

  return (
    <div className={styles.bkPicker} role="group" aria-label="选择恢复位置">
      <nav className={styles.bkPickerTrail} aria-label="当前位置">
        <button type="button" onClick={() => setTrail([])}>
          {spaceLabel(space)}
        </button>
        {trail.map((crumb, index) => (
          <span key={crumb.id}>
            <ChevronRight />
            <button type="button" onClick={() => setTrail(trail.slice(0, index + 1))}>
              {crumb.name}
            </button>
          </span>
        ))}
      </nav>
      <div className={styles.bkPickerList}>
        {trail.length > 0 && (
          <button
            type="button"
            className={`${styles.bkPickerRow} ${styles.up}`}
            onClick={() => setTrail(trail.slice(0, -1))}
          >
            <CornerLeftUp />
            上一级
          </button>
        )}
        {listing.isError && !listing.isFetching ? (
          <div className={workspaceStyles.bkInlineError} role="alert">
            <span>无法读取文件夹。{messageOf(listing.error)}</span>
            {!unusable && (
              <button
                type="button"
                className={styles.bkLink}
                onClick={() => void listing.refetch({ cancelRefetch: false })}
              >
                重试读取此文件夹
              </button>
            )}
          </div>
        ) : !folders ? (
          <p className={styles.bkPickerNote}>
            <Spinner small />
            正在读取文件夹…
          </p>
        ) : folders.length === 0 ? (
          <p className={styles.bkPickerNote}>这里没有子文件夹</p>
        ) : (
          folders.map((folder) => (
            <button
              key={folder.id}
              type="button"
              className={styles.bkPickerRow}
              onClick={() => setTrail([...trail, { id: folder.id, name: folder.name }])}
            >
              <Folder />
              {folder.name}
              <ChevronRight className={styles.trailing} />
            </button>
          ))
        )}
      </div>
      <div className={styles.bkPickerFoot}>
        <span>
          <FolderOpen />
          {[spaceLabel(space), ...trail.map((crumb) => crumb.name)].join(" / ")}
        </span>
        <button
          type="button"
          className={`${workspaceStyles.bkPrimary} ${styles.small} ${workspaceStyles.small}`}
          disabled={!ready}
          onClick={() => onPick(trail)}
        >
          恢复到这里
        </button>
      </div>
    </div>
  );
}
