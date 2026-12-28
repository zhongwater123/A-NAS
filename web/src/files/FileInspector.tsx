import { Copy, FileText, FolderOpen, History } from "lucide-react";
import { ReactNode, useId, useLayoutEffect, useRef, useState } from "react";

import type { FileEntry } from "../api.generated";
import { formatBytes } from "../lib/bytes";
import {
  isOfficeDocument,
  isPDFPreviewable,
  isPreviewableImage,
  isTextPreviewable,
  isVideoFile,
} from "../lib/fileTypes";
import { filePreviewURL } from "./api";
import { FileIcon } from "./FileIcon";
import styles from "./files.module.css";
import { FileBrowserItem, formatFileDate, othersSpace } from "./model";
import { fileVisualURL } from "./preview";
import type { TextPreview } from "./useTextPreview";

// FileInspector is the details pane: a preview of the selected item and
// what it is, or how many items are selected.
export function FileInspector({
  item,
  count,
  location,
  viewing,
  textPreview,
  previewFailed,
  onPreviewFailed,
  onView,
  onVersions,
}: {
  item?: FileBrowserItem;
  count: number;
  // The folder the item is in.
  location: string;
  viewing: boolean;
  textPreview?: TextPreview;
  // The item's picture could not be loaded; it shows its icon instead.
  previewFailed: boolean;
  onPreviewFailed: () => void;
  onView: (entry: FileEntry) => void;
  onVersions: (entry: FileEntry) => void;
}) {
  const titleId = useId();
  const textEntry = item?.entry?.kind === "file" && isTextPreviewable(item.name) ? item.entry : undefined;
  return (
    <aside className={styles.fileInspector} aria-label="详细信息" data-vnas-private={viewing ? othersSpace : undefined}>
      <header>详细信息</header>
      {count > 1 ? (
        <div className={styles.fileInspectorEmpty}>
          <Copy />
          <strong>已选择 {count} 个项目</strong>
          <span>可通过工具栏或右键菜单批量剪切、复制和删除</span>
        </div>
      ) : item ? (
        <>
          <div
            key={textEntry && JSON.stringify([textEntry.spaceId, textEntry.id])}
            className={`${styles.fileInspectorPreview} ${styles[item.kind] ?? ""} ${styles[item.resource ?? ""] ?? ""} ${isPreviewableImage(item.name) || isVideoFile(item.name) ? styles.image : isPDFPreviewable(item.name) ? styles.pdf : isTextPreviewable(item.name) ? styles.text : isOfficeDocument(item.name) ? styles.office : ""}`}
          >
            <InspectorPreview
              item={item}
              titleId={titleId}
              textPreview={textPreview}
              failed={previewFailed}
              onFailed={onPreviewFailed}
              onView={onView}
            />
          </div>
          <div className={styles.fileInspectorCopy}>
            <h3 id={textEntry ? titleId : undefined}>{item.name}</h3>
            <p>{item.type}</p>
            <dl>
              {/* The type is the line under the name; a row says only what that line does not. */}
              {item.kind === "resource" && (
                <>
                  <dt>打开方式</dt>
                  <dd>{item.detail}</dd>
                </>
              )}
              {item.kind === "file" && (
                <>
                  <dt>大小</dt>
                  <dd>{formatBytes(item.sizeBytes)}</dd>
                </>
              )}
              <dt>所在位置</dt>
              <dd>{location}</dd>
              {item.modifiedAt && (
                <>
                  <dt>修改时间</dt>
                  <dd>{formatFileDate(item.modifiedAt)}</dd>
                </>
              )}
            </dl>
            {item.entry?.kind === "file" && !viewing && (
              <button className={styles.fileInspectorAction} onClick={() => onVersions(item.entry!)}>
                <History />
                历史版本
              </button>
            )}
            {item.resource === "photos" && (
              <p className={styles.fileInspectorHint}>个人图库的照片由相册保存和整理，不作为文件显示在这里。</p>
            )}
            {item.resource === "movies" && (
              <p className={styles.fileInspectorHint}>
                打开影视中心，把个人空间或共享空间中的视频文件夹整理成媒体库。视频仍是这里的普通文件。
              </p>
            )}
            {item.resource === "music" && (
              <p className={styles.fileInspectorHint}>音乐会自动整理个人空间和共享空间里的音乐文件，文件留在原处。</p>
            )}
          </div>
        </>
      ) : (
        <div className={styles.fileInspectorEmpty}>
          <FolderOpen />
          <strong>选择一个项目</strong>
          <span>详细信息会显示在这里</span>
        </div>
      )}
    </aside>
  );
}

function InspectorPreview({
  item,
  titleId,
  textPreview,
  failed,
  onFailed,
  onView,
}: {
  item: FileBrowserItem;
  titleId: string;
  textPreview?: TextPreview;
  failed: boolean;
  onFailed: () => void;
  onView: (entry: FileEntry) => void;
}): ReactNode {
  const entry = item.entry?.kind === "file" ? item.entry : undefined;
  if (entry && isPreviewableImage(item.name)) {
    const src = fileVisualURL(entry);
    return <InspectorImage src={src} item={item} onOpen={() => onView(entry)} />;
  }
  if (entry && isVideoFile(item.name) && !failed)
    return <img src={fileVisualURL(entry)} alt={`${item.name} 的预览`} onError={onFailed} />;
  if (entry && isPDFPreviewable(item.name))
    return <iframe src={filePreviewURL(entry.id)} title={`${item.name} 的预览`} />;
  if (entry && isTextPreviewable(item.name)) return <InspectorTextPreview titleId={titleId} preview={textPreview} />;
  if (entry && isOfficeDocument(item.name))
    return (
      <div className={styles.filePreviewUnavailable}>
        <FileText />
        <strong>需要文档转换服务</strong>
        <span>Word 与 PowerPoint 无法由浏览器原生可靠预览。</span>
      </div>
    );
  return <FileIcon item={item} />;
}

function InspectorImage({ src, item, onOpen }: { src: string; item: FileBrowserItem; onOpen: () => void }) {
  // Failures belong to this rendered URL, not to the editable file ID.
  const [attempt, setAttempt] = useState({ src, failed: false });
  const image = useRef<HTMLImageElement>(null);
  if (attempt.src !== src) setAttempt({ src, failed: false });
  if (attempt.src === src && attempt.failed) return <FileIcon item={item} />;
  return (
    <button
      type="button"
      className={styles.fileInspectorZoom}
      title="点击预览"
      aria-label={`预览 ${item.name}`}
      onClick={onOpen}
    >
      <img
        key={src}
        ref={image}
        src={src}
        alt={`${item.name} 的预览`}
        onError={(event) => {
          if (image.current === event.currentTarget) setAttempt({ src, failed: true });
        }}
      />
    </button>
  );
}

function InspectorTextPreview({ titleId, preview }: { titleId: string; preview?: TextPreview }) {
  const content = useRef<HTMLPreElement>(null);
  const status = useRef<HTMLSpanElement>(null);
  const retry = useRef<HTMLButtonElement>(null);
  const canRetry = preview?.content === undefined && Boolean(preview?.retry || preview?.retrying);
  const [retryFocused, setRetryFocused] = useState(false);
  const keepRetry = retryFocused && (preview?.content !== undefined || Boolean(preview?.error));

  useLayoutEffect(() => {
    // Keep the retiring button in the DOM until we can check its actual focus.
    if (!canRetry && retry.current && retry.current.ownerDocument.activeElement === retry.current) {
      (content.current ?? status.current)?.focus({ preventScroll: true });
    }
  }, [canRetry, keepRetry]);

  const message = preview?.error || (preview?.content === "" ? "文本内容为空" : undefined);
  const showMessage = Boolean(message) || canRetry || keepRetry;
  if (!showMessage && preview?.content === undefined) {
    return <span className="loader" role="status" aria-label="正在读取文本预览" />;
  }

  return (
    <div role="region" aria-label="文本预览" aria-describedby={titleId}>
      {showMessage && (
        <div className={styles.filePreviewMessage}>
          {message && (
            <span ref={status} role="status" tabIndex={-1}>
              {message}
            </span>
          )}
          {(canRetry || keepRetry) && (
            <button
              ref={retry}
              onFocus={() => setRetryFocused(true)}
              onBlur={() => setRetryFocused(false)}
              type="button"
              className={styles.fileInspectorAction}
              aria-disabled={!canRetry || preview?.retrying}
              onClick={canRetry ? preview?.retry : undefined}
            >
              重试文本预览
            </button>
          )}
        </div>
      )}
      {preview?.content !== undefined && (
        <pre ref={content} tabIndex={-1}>
          {preview.content}
        </pre>
      )}
    </div>
  );
}
