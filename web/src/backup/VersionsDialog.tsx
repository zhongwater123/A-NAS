import { CopyPlus, Download, History, RotateCcw } from "lucide-react";
import { useEffect, useState } from "react";

import type { FileEntry, Space } from "../api.generated";
import { listEntries } from "../files/api";
import { formatBytes } from "../lib/bytes";
import { spaceLabel } from "../lib/spaces";
import { Dialog, EmptyState, EntryIcon, Notice, Spinner } from "../ui/workspace";
import workspaceStyles from "../ui/workspace.module.css";
import {
  canRetryBackupRead,
  listVersions,
  messageOf,
  restoreEntry,
  type SnapshotMatch,
  type SnapshotVersion,
  snapshotDownloadURL,
} from "./api";
import styles from "./backup.module.css";
import { formatDateTime, formatDay, restoredName } from "./format";
import { RestoreDialog, type RestoreRequest } from "./RestoreDialog";
import { snapshotTitle } from "./SnapshotsPage";

const versionTime = (version: SnapshotVersion) => formatDateTime(version.modifiedAt ?? version.createdAt);

// VersionsDialog is 历史版本 in the file manager: the versions of one file
// that the space's snapshots hold, to download, copy back beside it, or put
// back in its place while the current file goes to the recycle bin.
export function VersionsDialog({
  file,
  space,
  folders,
  onClose,
}: {
  file: FileEntry;
  space: Space;
  // Folder names from the space root down to the file's folder.
  folders: string[];
  onClose: () => void;
}) {
  const [current, setCurrent] = useState<FileEntry | undefined>(file);
  const entry = current ?? file;
  const [match, setMatch] = useState<SnapshotMatch>();
  const [error, setError] = useState("");
  const [retryRead, setRetryRead] = useState(false);
  const [readAttempt, setReadAttempt] = useState(0);
  const [replacing, setReplacing] = useState<SnapshotVersion>();
  const [replaceError, setReplaceError] = useState("");
  const [copying, setCopying] = useState<RestoreRequest>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: "success" | "danger"; text: string }>();

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    listVersions(file.id, signal)
      .then((items) => {
        if (!signal.aborted) setMatch(items);
      })
      .catch((caught: unknown) => {
        if (signal.aborted) return;
        setError(messageOf(caught));
        setRetryRead(canRetryBackupRead(caught));
      });
    return () => controller.abort();
  }, [file.id, readAttempt]);

  const currentFolders = match ? match.path.split("/").slice(0, -1) : folders;
  const location = [spaceLabel(space), ...currentFolders].join(" / ");
  const snapshotOf = (version: SnapshotVersion) => ({
    id: version.snapshotId,
    name: snapshotTitle({ name: version.snapshotName, origin: version.origin }),
    createdAt: version.createdAt,
  });
  const copy = (version: SnapshotVersion) =>
    setCopying({
      space,
      folders: currentFolders,
      snapshot: snapshotOf(version),
      entry: { id: version.entryId, name: entry.name, kind: "file" },
      name: restoredName(entry.name, "file"),
    });
  const replace = async () => {
    if (!replacing) return;
    setBusy(true);
    setReplaceError("");
    try {
      const restored = await restoreEntry(
        replacing.snapshotId,
        replacing.entryId,
        entry.parentId ?? "",
        entry.name,
        true,
      );
      const sameFolder = restored.spaceId === entry.spaceId && (restored.parentId ?? "") === (entry.parentId ?? "");
      const inPlace = sameFolder && restored.name === entry.name;
      setReplacing(undefined);
      setCurrent(undefined);
      setMatch(undefined);
      setError("");

      // A parent keeps its ID through a rename. Read the saved file's own
      // path; if it is gone already, the receipt still confirms its name.
      const report = (path: string) =>
        setNotice({
          tone: "success",
          text: inPlace
            ? `已还原到 ${versionTime(replacing)} 的版本：“${path}”。`
            : `未在原位置还原，已另存为“${path}”。`,
        });
      report(restored.name);
      const savedHistory = await listVersions(restored.id).catch(() => undefined);
      if (savedHistory && restored.spaceId === space.id) {
        report([spaceLabel(space), ...savedHistory.path.split("/")].join(" / "));
      }
      try {
        // A numbered copy leaves the original name to the concurrent writer.
        const original = inPlace
          ? restored
          : (await listEntries(entry.spaceId, entry.parentId)).find(
              (item) => item.kind === "file" && item.name === entry.name,
            );
        if (original) {
          const found = inPlace ? savedHistory : await listVersions(original.id);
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
      setReplaceError(messageOf(caught));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={styles.bkLayer} data-vnas-private="快照里的历史版本">
      <Dialog
        title="历史版本"
        icon={<History />}
        wide
        busy={busy}
        onClose={onClose}
        footer={
          <button type="button" className={workspaceStyles.bkSecondary} data-autofocus onClick={onClose}>
            完成
          </button>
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
        {error ? (
          <Notice tone="danger">
            {error}
            {retryRead && (
              <button
                type="button"
                className={workspaceStyles.bkLink}
                onClick={() => {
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
          <div className={`${styles.bkLoading} ${styles.inline}`}>
            <Spinner small />
            正在读取快照中的版本…
          </div>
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
                      onClick={() => {
                        setReplaceError("");
                        setReplacing(version);
                      }}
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
          onClose={() => setReplacing(undefined)}
          footer={
            <>
              <button
                type="button"
                className={workspaceStyles.bkSecondary}
                disabled={busy}
                onClick={() => setReplacing(undefined)}
              >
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
            “{entry.name}”会换成 {versionTime(replacing)} 的版本（{formatBytes(replacing.sizeBytes)}
            ）。现在的文件会移到回收站，30 天内可以恢复。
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
          onClose={() => setCopying(undefined)}
          onBackground={() => undefined}
          onRestored={(restored) => {
            setCopying(undefined);
            setNotice({ tone: "success", text: `已另存为“${restored.name}”。` });
          }}
          onFailed={(message) => {
            setCopying(undefined);
            setNotice({ tone: "danger", text: message });
          }}
        />
      )}
    </div>
  );
}
