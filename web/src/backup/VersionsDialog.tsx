import { CopyPlus, Download, History, RotateCcw } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { APIError } from "../api/client";
import type { FileEntry, Space } from "../api.generated";
import { listEntries } from "../files/api";
import { formatBytes } from "../lib/bytes";
import { spaceLabel } from "../lib/spaces";
import { Dialog, EmptyState, EntryIcon, Notice, Spinner } from "../ui/workspace";
import workspaceStyles from "../ui/workspace.module.css";
import {
  canRetryBackupRead,
  listVerifiedFileVersions,
  messageOf,
  refused,
  restoreEntry,
  type SnapshotMatch,
  type SnapshotVersion,
  snapshotDownloadURL,
  statedReason,
} from "./api";
import styles from "./backup.module.css";
import { formatDateTime, formatDay, restoredName, snapshotTitle } from "./format";
import { RestoreDialog, type RestoreRequest } from "./RestoreDialog";

const versionTime = (version: SnapshotVersion) => formatDateTime(version.modifiedAt ?? version.createdAt);

const movedFile = "原位置已没有原来的文件，或它的位置已变化。请关闭后从文件管理重新打开历史版本。";

function sameFileLocation(left: FileEntry, right: FileEntry) {
  return (
    left.kind === "file" &&
    right.kind === "file" &&
    left.id === right.id &&
    left.spaceId === right.spaceId &&
    (left.parentId ?? "") === (right.parentId ?? "") &&
    left.name === right.name
  );
}

interface VersionsDialogProps {
  file: FileEntry;
  space: Space;
  // Folder names from the space root down to the file's folder.
  folders: string[];
  onClose: () => void;
}

// The file manager may open a different file. A confirmation and any reads
// in this dialog belong to the file and location it was opened for.
export function VersionsDialog(props: VersionsDialogProps) {
  const { file, space } = props;
  const scope = JSON.stringify([space.id, file.spaceId, file.parentId ?? "", file.id, file.name]);
  return <FileVersions key={scope} {...props} />;
}

// The versions can be downloaded, copied beside the file or put back in its
// place while the current one goes to the recycle bin.
function FileVersions({ file, space, folders, onClose }: VersionsDialogProps) {
  const [current, setCurrent] = useState<FileEntry | undefined>(file);
  const entry = current ?? file;
  const [match, setMatch] = useState<SnapshotMatch>();
  const [error, setError] = useState("");
  const [retryRead, setRetryRead] = useState(false);
  const [readAttempt, setReadAttempt] = useState(0);
  const [savedRetry, setSavedRetry] = useState<{ entry: FileEntry; version: SnapshotVersion }>();
  const [replacing, setReplacing] = useState<{ version: SnapshotVersion; entry: FileEntry; path: string }>();
  const [replaceError, setReplaceError] = useState("");
  const [copying, setCopying] = useState<RestoreRequest>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: "success" | "danger"; text: string }>();
  const [unconfirmed, setUnconfirmed] = useState<{ entry: FileEntry; path: string; hint: string }>();
  const [checking, setChecking] = useState(false);
  // Either sheet can receive keyboard events. Claim the interaction before
  // React renders disabled controls.
  const action = useRef<"check" | "confirm" | "replace" | "copy" | undefined>(undefined);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    listVerifiedFileVersions({ id: file.id, name: file.name, kind: file.kind }, signal)
      .then((items) => {
        if (!signal.aborted) setMatch(items);
      })
      .catch((caught: unknown) => {
        if (signal.aborted) return;
        setError(messageOf(caught));
        setRetryRead(
          canRetryBackupRead(caught) || (caught instanceof APIError && caught.code === "malformed_response"),
        );
      });
    return () => controller.abort();
  }, [file.id, file.name, file.kind, readAttempt]);

  const currentFolders = match ? match.path.split("/").slice(0, -1) : folders;
  const location = [spaceLabel(space), ...currentFolders].join(" / ");
  const snapshotOf = (version: SnapshotVersion) => ({
    id: version.snapshotId,
    name: snapshotTitle({ name: version.snapshotName, origin: version.origin }),
    createdAt: version.createdAt,
  });
  const copy = (version: SnapshotVersion) => {
    if (action.current) return;
    action.current = "copy";
    setCopying({
      space,
      folders: currentFolders,
      snapshot: snapshotOf(version),
      entry: { id: version.entryId, name: entry.name, kind: "file" },
      name: restoredName(entry.name, "file"),
    });
  };
  const closeCopy = () => {
    if (action.current !== "copy") return;
    action.current = undefined;
    setCopying(undefined);
  };
  const closeHistory = () => {
    if (action.current !== "copy") onClose();
  };
  const clearHistory = () => {
    setCurrent(undefined);
    setMatch(undefined);
    setError("");
  };
  // A check the person starts ends with the dialog.
  const lifetime = useRef<AbortController>(undefined);
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => controller.abort();
  }, []);
  const refreshOriginal = async () => {
    if (action.current || !unconfirmed) return;
    const signal = lifetime.current?.signal;
    action.current = "check";
    setChecking(true);
    clearHistory();
    const target = unconfirmed.entry;
    const parent = target.parentId ?? "";
    try {
      const original = (await listEntries(target.spaceId, parent, signal)).find((item) =>
        sameFileLocation(item, target),
      );
      if (!original) {
        setError(movedFile);
        return;
      }
      const found = await listVerifiedFileVersions(original, signal);
      // History is keyed by the file's current path, not the snapshot path.
      // Do not silently transfer an open confirmation to a different file.
      if (!found.inSpace || found.kind !== "file" || found.name !== original.name || found.path !== unconfirmed.path) {
        setError(movedFile);
        return;
      }
      setCurrent(original);
      setMatch(found);
    } catch (caught) {
      setError(`无法刷新原文件的历史版本：${messageOf(caught)}`);
    } finally {
      action.current = undefined;
      setChecking(false);
    }
  };

  const retrySavedHistory = async () => {
    if (action.current || !savedRetry) return;
    const signal = lifetime.current?.signal;
    action.current = "check";
    setChecking(true);
    setError("");
    try {
      const found = await listVerifiedFileVersions(savedRetry.entry, signal);
      if (signal?.aborted) return;
      setCurrent(savedRetry.entry);
      setMatch(found);
      setSavedRetry(undefined);
      setNotice({
        tone: "success",
        text: `已还原到 ${versionTime(savedRetry.version)} 的版本：“${[spaceLabel(space), ...found.path.split("/")].join(" / ")}”。`,
      });
    } catch (caught) {
      if (signal?.aborted) return;
      setError("暂时无法读取已还原文件的位置和历史版本。");
      if (!canRetryBackupRead(caught) && !(caught instanceof APIError && caught.code === "malformed_response")) {
        setSavedRetry(undefined);
      }
    } finally {
      action.current = undefined;
      if (!signal?.aborted) setChecking(false);
    }
  };

  const canChoose = Boolean(!busy && !checking && !replacing && !copying && match && current?.spaceId === space.id);
  const chooseReplacement = (version: SnapshotVersion) => {
    if (action.current || !canChoose || !current || !match) return;
    action.current = "confirm";
    setReplaceError("");
    setReplacing({ version, entry: current, path: match.path });
  };

  const closeReplacement = () => {
    if (action.current !== "confirm") return;
    action.current = undefined;
    setReplacing(undefined);
  };

  const replace = async () => {
    if (action.current !== "confirm" || !replacing) return;
    const { version, entry: target, path } = replacing;
    action.current = "replace";
    setBusy(true);
    setReplaceError("");
    let keepConfirmation = false;
    try {
      const restored = await restoreEntry(version.snapshotId, version.entryId, target.parentId ?? "", target.name, {
        previousFileId: target.id,
        spaceId: target.spaceId,
      });
      const inPlace = restored.name === target.name;
      setReplacing(undefined);
      setUnconfirmed(undefined);
      setSavedRetry(undefined);
      clearHistory();

      // A parent keeps its ID through a rename. Read the saved file's own
      // path; if it is gone already, the receipt still confirms its name.
      const report = (path: string) =>
        setNotice({
          tone: "success",
          text: inPlace
            ? `已还原到 ${versionTime(version)} 的版本：“${path}”。`
            : `未在原位置还原，已另存为“${path}”。`,
        });
      report(restored.name);
      const savedHistory = await listVerifiedFileVersions(restored).catch((caught: unknown) => {
        if (
          inPlace &&
          restored.spaceId === space.id &&
          (canRetryBackupRead(caught) || (caught instanceof APIError && caught.code === "malformed_response"))
        ) {
          setSavedRetry({ entry: restored, version });
        }
        return undefined;
      });
      if (savedHistory && restored.spaceId === space.id) {
        report([spaceLabel(space), ...savedHistory.path.split("/")].join(" / "));
      }
      try {
        // A numbered copy leaves the original name to the concurrent writer.
        const original = inPlace
          ? restored
          : (await listEntries(target.spaceId, target.parentId)).find(
              (item) => item.kind === "file" && item.name === target.name,
            );
        if (original) {
          const found = inPlace ? savedHistory : await listVerifiedFileVersions(original);
          if (found) {
            setCurrent(original);
            setMatch(found);
          } else {
            setError("暂时无法读取已还原文件的位置和历史版本。");
          }
        } else {
          setError("原位置已没有这个文件，请关闭后从文件管理重新打开历史版本。");
        }
      } catch (caught) {
        setError(`无法刷新原文件的历史版本：${messageOf(caught)}`);
      }
    } catch (caught) {
      if (refused(caught)) {
        keepConfirmation = true;
        setReplaceError(messageOf(caught));
      } else {
        // A list read can show the current file, never settle a lost receipt.
        // Even a stated reason, such as a name conflict, can arrive after the
        // current file was moved to the bin.
        // Discard the old confirmation before offering only a read.
        setReplacing(undefined);
        setNotice(undefined);
        setUnconfirmed({ entry: target, path, hint: statedReason(caught) });
        clearHistory();
      }
    } finally {
      action.current = keepConfirmation ? "confirm" : undefined;
      setBusy(false);
    }
  };

  return (
    <div className={styles.bkLayer} data-vnas-private="快照里的历史版本">
      <Dialog
        title="历史版本"
        icon={<History />}
        wide
        busy={busy || Boolean(copying)}
        onClose={closeHistory}
        footer={
          <>
            {unconfirmed && (
              <button
                type="button"
                className={workspaceStyles.bkSecondary}
                disabled={busy || checking || Boolean(replacing) || Boolean(copying)}
                onClick={() => void refreshOriginal()}
              >
                刷新原位置
              </button>
            )}
            <button
              type="button"
              className={workspaceStyles.bkSecondary}
              data-autofocus
              disabled={Boolean(copying)}
              onClick={closeHistory}
            >
              完成
            </button>
          </>
        }
      >
        <div className={styles.bkHistoryFile}>
          <EntryIcon kind="file" />
          <div>
            <strong title={entry.name}>{entry.name}</strong>
            {current && (
              <small title={location}>
                {location} · 现在 {formatBytes(entry.sizeBytes)}，修改于 {formatDateTime(entry.modifiedAt)}
              </small>
            )}
          </div>
        </div>
        {notice &&
          (notice.tone === "success" ? (
            <div className={`${workspaceStyles.bkNotice} ${workspaceStyles.success}`} role="status">
              {notice.text}
            </div>
          ) : (
            <Notice tone="danger">{notice.text}</Notice>
          ))}
        {unconfirmed && (
          <Notice tone="danger">
            <span>
              还原结果未确认。{unconfirmed.hint && `${unconfirmed.hint}。`}
              刷新只显示原位置目前的情况，不能确认这次是否还原。
            </span>
          </Notice>
        )}
        {error ? (
          <Notice tone="danger">
            {error}
            {(retryRead || savedRetry) && (
              <button
                type="button"
                className={workspaceStyles.bkLink}
                disabled={checking || busy}
                onClick={() => {
                  if (savedRetry) {
                    void retrySavedHistory();
                    return;
                  }
                  setError("");
                  setRetryRead(false);
                  setReadAttempt((attempt) => attempt + 1);
                }}
              >
                重试
              </button>
            )}
          </Notice>
        ) : !match ? (
          (!unconfirmed || checking) && (
            <div className={`${styles.bkLoading} ${styles.inline}`}>
              <Spinner small />
              正在读取快照中的版本…
            </div>
          )
        ) : match.versions.length === 0 ? (
          <EmptyState icon={<History />} title="快照里还没有这个文件">
            它是在最近一次快照之后才出现的。之后每次拍摄快照，都会留下它当时的样子。
          </EmptyState>
        ) : (
          <ol className={`${styles.bkVersions} ${styles.bkHistoryVersions}`} aria-label="版本">
            {match.versions.map((version, index) => (
              <li key={`${version.snapshotId}:${version.entryId}`}>
                <span
                  className={`${styles.bkVersionDot}${version.current || (index === 0 && !match.versions.some((item) => item.current)) ? ` ${styles.newest}` : ""}`}
                  aria-hidden="true"
                />
                <div className={styles.bkVersionCopy}>
                  <strong>
                    {version.modifiedAt ? `修改于 ${formatDateTime(version.modifiedAt)}` : "版本"}
                    <span> · {formatBytes(version.sizeBytes)}</span>
                    {version.current && <em className={styles.current}>当前版本</em>}
                  </strong>
                  <small>
                    {version.snapshots > 1
                      ? `保存在 ${version.snapshots} 份快照中 · ${formatDay(version.oldestAt)} 至 ${formatDay(version.createdAt)}`
                      : `保存在${snapshotOf(version).name === "定时快照" ? "定时快照" : `快照“${version.snapshotName}”`} · ${formatDateTime(version.createdAt)}`}
                  </small>
                </div>
                <div className={styles.bkVersionActions}>
                  <a
                    className={workspaceStyles.bkIconButton}
                    href={snapshotDownloadURL(version.snapshotId, version.entryId)}
                    download={entry.name}
                    aria-label={`下载 ${versionTime(version)} 的版本`}
                    title="下载"
                  >
                    <Download />
                  </a>
                  <button
                    type="button"
                    className={styles.bkTextButton}
                    aria-label={`把 ${versionTime(version)} 的版本另存一份`}
                    title="在原文件夹另存一份，不动现在的文件"
                    disabled={busy || checking || Boolean(replacing) || Boolean(copying)}
                    onClick={() => copy(version)}
                  >
                    <CopyPlus />
                    另存一份
                  </button>
                  {!version.current && (
                    <button
                      type="button"
                      className={workspaceStyles.bkRestoreButton}
                      aria-label={`还原到 ${versionTime(version)} 的版本`}
                      title="换回这个版本，现在的文件移到回收站"
                      disabled={!canChoose}
                      onClick={() => chooseReplacement(version)}
                    >
                      <RotateCcw />
                      还原
                    </button>
                  )}
                </div>
              </li>
            ))}
          </ol>
        )}
        {match && match.versions.some((version) => !version.current) && (
          <p className={workspaceStyles.bkFine}>
            “还原”把文件换回那个版本，现在的文件移到回收站；“另存一份”在旁边多存一个文件，不动现在的文件。
          </p>
        )}
      </Dialog>
      {replacing && (
        <Dialog
          title="还原到这个版本？"
          icon={<RotateCcw />}
          busy={busy}
          onClose={closeReplacement}
          footer={
            <>
              <button type="button" className={workspaceStyles.bkSecondary} disabled={busy} onClick={closeReplacement}>
                取消
              </button>
              <button
                type="button"
                className={workspaceStyles.bkPrimary}
                disabled={busy}
                onClick={() => void replace()}
              >
                {busy ? (
                  <>
                    <Spinner small />
                    正在还原…
                  </>
                ) : (
                  "还原"
                )}
              </button>
            </>
          }
        >
          <p className={workspaceStyles.bkDialogText}>
            “{replacing.entry.name}”会换成 {versionTime(replacing.version)} 的版本（
            {formatBytes(replacing.version.sizeBytes)}）。现在的文件会移到回收站，30 天内可以恢复。
          </p>
          {replaceError && (
            <div className={workspaceStyles.bkInlineError} role="alert">
              <span>{replaceError}</span>
            </div>
          )}
        </Dialog>
      )}
      {copying && (
        <RestoreDialog
          request={copying}
          onClose={closeCopy}
          onRestored={(restored) => {
            closeCopy();
            setNotice({ tone: "success", text: `已另存为“${restored.name}”。` });
          }}
          onFailed={(message) => {
            closeCopy();
            setNotice({ tone: "danger", text: message });
          }}
        />
      )}
    </div>
  );
}
