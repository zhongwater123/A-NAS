import { CSSProperties, useMemo } from "react";

import { formatBytes } from "../lib/bytes";
import { useTransfers } from "../transfers/store";
import styles from "./files.module.css";
import { FileBrowserItem, FileView } from "./model";

// FileStatusBar counts what the folder shows and follows uploads into the
// open space, which open in the transfer center.
export function FileStatusBar({
  shown,
  total,
  filtered,
  spaceID,
  view,
  preparingDownloads,
  onOpenTransfers,
}: {
  // The items shown, after the search, of the total the folder holds.
  shown: FileBrowserItem[];
  total: number;
  filtered: boolean;
  spaceID: string;
  view: FileView;
  preparingDownloads: number;
  onOpenTransfers: () => void;
}) {
  const transfers = useTransfers();
  const { fileCount, directoryCount, resourceCount, totalSize } = useMemo(() => {
    let fileCount = 0;
    let directoryCount = 0;
    let resourceCount = 0;
    let totalSize = 0;
    for (const item of shown) {
      if (item.kind === "file") {
        fileCount++;
        totalSize += item.sizeBytes;
      } else if (item.kind === "directory") directoryCount++;
      else if (item.kind === "resource") resourceCount++;
    }
    return { fileCount, directoryCount, resourceCount, totalSize };
  }, [shown]);
  const uploadsHere = transfers.uploads.filter(
    (upload) =>
      upload.target.spaceId === spaceID &&
      ["queued", "running", "paused", "waiting", "conflict"].includes(upload.phase),
  );
  const uploadBytes = uploadsHere.reduce((sum, upload) => sum + upload.size, 0);
  const uploadPercent = uploadBytes
    ? Math.round((uploadsHere.reduce((sum, upload) => sum + upload.transferred, 0) / uploadBytes) * 100)
    : 0;
  const uploadAttention = uploadsHere.some((upload) => upload.phase === "conflict" || upload.phase === "waiting");
  const counts = [
    resourceCount && `${resourceCount} 个快捷方式`,
    directoryCount && `${directoryCount} 个文件夹`,
    fileCount && `${fileCount} 个文件`,
  ].filter(Boolean);
  return (
    <footer className={styles.fileStatusBar}>
      <span>
        {counts.length ? counts.join("，") : "0 个项目"}
        <span aria-live="polite">{preparingDownloads > 0 && ` · 正在准备 ${preparingDownloads} 项下载…`}</span>
      </span>
      <span>{filtered && `已筛选 ${shown.length}/${total} 项`}</span>
      <span>{totalSize > 0 && `文件共 ${formatBytes(totalSize)}`}</span>
      {uploadsHere.length > 0 && (
        <button
          className={`${styles.fileTransferChip} ${uploadAttention ? styles.attention : ""}`}
          title="在传输中心查看上传"
          aria-label={
            uploadAttention
              ? `${uploadsHere.length} 个上传需要处理，在传输中心查看`
              : `正在上传 ${uploadsHere.length} 个文件，已完成 ${uploadPercent}%，在传输中心查看`
          }
          onClick={onOpenTransfers}
        >
          <span className={styles.fileTransferRing} style={{ "--percent": uploadPercent } as CSSProperties} />
          <span>
            {uploadAttention ? `${uploadsHere.length} 个需处理` : `上传 ${uploadsHere.length} · ${uploadPercent}%`}
          </span>
        </button>
      )}
      <span>{view === "list" ? "列表视图" : "图标视图"}</span>
    </footer>
  );
}
