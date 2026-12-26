import {
  ChevronLeft,
  ChevronRight,
  Download,
  ExternalLink,
  FileText,
  ImageOff,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { KeyboardEvent, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import type { FileEntry } from "../api.generated";
import { formatBytes } from "../lib/bytes";
import { isPDFPreviewable, isTextPreviewable } from "../lib/fileTypes";
import viewerStyles from "../ui/viewer.module.css";
import { fileVisualURL } from "./preview";
import type { TextPreview } from "./useTextPreview";

// A press that moved this far, in px, before its release was a drag, not a click.
const dragDistance = 6;

// FileViewer shows the images, PDFs and text files of the open folder over
// the file manager, one at a time, straight from the file endpoint; nothing
// is saved until the user asks for a download
// (docs/specs/basic-storage-and-sharing.md).
export function FileViewer({
  entries,
  content,
  index,
  onIndex,
  onClose,
  onDownload,
  vnasPrivate,
}: {
  entries: FileEntry[];
  content?: TextPreview;
  index: number;
  onIndex: (index: number) => void;
  onClose: () => void;
  onDownload: (entry: FileEntry) => void;
  /** Set when VNAS may not read what is shown (assistant/webosControl.ts). */
  vnasPrivate?: string;
}) {
  const layer = useRef<HTMLDivElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const zoomControl = useRef<HTMLButtonElement | null>(null);
  const setZoomControl = useCallback((node: HTMLButtonElement | null) => {
    const previous = zoomControl.current;
    // Retiring the focused zoom button must not strand the viewer keyboard.
    // Never move focus back from the file list or another window.
    if (!node && previous && document.activeElement === previous) layer.current?.focus({ preventScroll: true });
    zoomControl.current = node;
  }, []);
  const previousPager = useRef<HTMLButtonElement | null>(null);
  const nextPager = useRef<HTMLButtonElement | null>(null);
  const retiredPager = useRef<{ direction: "previous" | "next"; node: HTMLButtonElement } | null>(null);
  const setPreviousPager = useCallback((node: HTMLButtonElement | null) => {
    const previous = previousPager.current;
    if (!node && previous && document.activeElement === previous)
      retiredPager.current = { direction: "previous", node: previous };
    previousPager.current = node;
  }, []);
  const setNextPager = useCallback((node: HTMLButtonElement | null) => {
    const previous = nextPager.current;
    if (!node && previous && document.activeElement === previous)
      retiredPager.current = { direction: "next", node: previous };
    nextPager.current = node;
  }, []);
  useLayoutEffect(() => {
    const retired = retiredPager.current;
    retiredPager.current = null;
    if (!retired || retired.node.isConnected || document.activeElement !== document.body) return;
    // Image and PDF layouts have different pager nodes. Keep the logical
    // navigation control, or focus the viewer if paging is no longer possible.
    const replacement = retired.direction === "previous" ? previousPager.current : nextPager.current;
    (replacement ?? layer.current)?.focus({ preventScroll: true });
  });
  const entry = entries[index];
  const pdf = isPDFPreviewable(entry.name);
  const text = !pdf && isTextPreviewable(entry.name);
  const src = fileVisualURL(entry);
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");
  const [size, setSize] = useState<{ width: number; height: number }>();
  const [zoomed, setZoomed] = useState(false);
  const many = entries.length > 1;

  useEffect(() => {
    const returnTo = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    const viewer = layer.current;
    viewer?.focus({ preventScroll: true });
    return () => {
      // A different window may already have focus when it asks to open a folder.
      const focused = document.activeElement;
      if (focused === document.body || viewer?.contains(focused)) returnTo?.focus({ preventScroll: true });
    };
  }, []);
  // The ref of what the stage shows of a file that can take the focus. It goes
  // with the file, and the focus in it goes to the viewer, whose keys would
  // otherwise stop working; the cleanup runs while it is still in the page.
  const keepFocus = useCallback(
    (shown: HTMLElement | null) => () => {
      if (shown?.contains(document.activeElement)) layer.current?.focus({ preventScroll: true });
    },
    [],
  );
  // Where a press on the stage itself, beside the file, began. A click goes to
  // what both of its ends have in common, so one that selected text from or
  // to beyond its edge would otherwise count as a click beside the file.
  const beside = useRef<{ x: number; y: number }>(undefined);
  // A changed preview URL belongs to a different rendition, even for the same file ID.
  const shown = JSON.stringify([entry.id, pdf, src]);
  const [shownBefore, setShownBefore] = useState(shown);
  if (shownBefore !== shown) {
    setShownBefore(shown);
    setState(pdf ? "ready" : "loading");
    setSize(undefined);
    setZoomed(false);
  }

  const step = (delta: number) => onIndex((index + delta + entries.length) % entries.length);
  const keyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.stopPropagation();
      onClose();
    }
    if (pdf) return;
    if (event.key === "Tab" && !event.defaultPrevented) {
      const viewer = event.currentTarget;
      const focused = viewer.ownerDocument.activeElement;
      if (viewer.contains(focused)) {
        // Include the scrollable text in the tab order. Collect the
        // current controls because zoom, failure downloads and paging can change.
        const controls = viewer.querySelectorAll<HTMLElement>("a[href], button:enabled, pre[tabindex]");
        const first = controls[0];
        const last = controls[controls.length - 1];
        const next =
          event.shiftKey && (focused === first || focused === viewer)
            ? last
            : !event.shiftKey && focused === last
              ? first
              : undefined;
        if (next) {
          event.preventDefault();
          next.focus();
        }
      }
    }
    if (event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return;
    if (many && event.key === "ArrowLeft") {
      event.preventDefault();
      step(-1);
    }
    if (many && event.key === "ArrowRight") {
      event.preventDefault();
      step(1);
    }
  };

  const details = [
    formatBytes(entry.sizeBytes),
    size && `${size.width} × ${size.height}`,
    many && `${index + 1} / ${entries.length}`,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <div
      ref={layer}
      className={viewerStyles.fvLayer}
      role="dialog"
      aria-modal="true"
      aria-label={`预览 ${entry.name}`}
      tabIndex={-1}
      onKeyDown={keyDown}
      data-vnas-private={vnasPrivate}
    >
      <header className={viewerStyles.fvBar}>
        <div className={viewerStyles.fvTitle}>
          <strong title={entry.name}>{entry.name}</strong>
          <small>{details}</small>
        </div>
        <div className={viewerStyles.fvActions}>
          {!pdf && !text && state === "ready" && (
            <button
              type="button"
              className={viewerStyles.fvIcon}
              ref={setZoomControl}
              aria-label={zoomed ? "适合窗口" : "实际大小"}
              title={zoomed ? "适合窗口" : "实际大小"}
              onClick={() => setZoomed(!zoomed)}
            >
              {zoomed ? <ZoomOut /> : <ZoomIn />}
            </button>
          )}
          {/* The server sends a text file only as a download (internal/filesapi), so a new tab would not show it. */}
          {!text && (
            <a
              className={viewerStyles.fvIcon}
              href={src}
              target="_blank"
              rel="noopener noreferrer"
              aria-label="在新标签页打开"
              title="在新标签页打开"
            >
              <ExternalLink />
            </a>
          )}
          <button type="button" className={viewerStyles.fvDownload} onClick={() => onDownload(entry)}>
            <Download />
            下载
          </button>
          <button
            type="button"
            className={viewerStyles.fvIcon}
            aria-label="关闭预览"
            title="关闭 (Esc)"
            onClick={onClose}
          >
            <X />
          </button>
        </div>
      </header>

      <div
        className={`${viewerStyles.fvStage}${zoomed ? ` ${viewerStyles.zoomed}` : ""}`}
        onMouseDown={(event) => {
          beside.current = event.target === event.currentTarget ? { x: event.clientX, y: event.clientY } : undefined;
        }}
        onClick={(event) => {
          const from = beside.current;
          if (event.target !== event.currentTarget || !from || zoomed) return;
          if (Math.hypot(event.clientX - from.x, event.clientY - from.y) < dragDistance) onClose();
        }}
      >
        {pdf ? (
          <iframe key={entry.id} className={viewerStyles.fvPdf} src={src} title={entry.name} />
        ) : text ? (
          content?.content !== undefined ? (
            // A region the keyboard can focus, so a long text scrolls with it too.
            <pre
              key={entry.id}
              ref={keepFocus}
              className={viewerStyles.fvText}
              role="region"
              tabIndex={0}
              aria-label={`${entry.name} 的内容`}
            >
              {content.content}
            </pre>
          ) : content?.error ? (
            <div ref={keepFocus} className={viewerStyles.fvFailed} role="alert">
              <FileText />
              <strong>无法预览这个文件</strong>
              <span>{content.error}</span>
              <button type="button" className={viewerStyles.fvDownload} onClick={() => onDownload(entry)}>
                <Download />
                下载
              </button>
            </div>
          ) : (
            <div className={viewerStyles.fvLoading} role="status">
              <span className={viewerStyles.fvSpinner} />
              正在载入 · {formatBytes(entry.sizeBytes)}
            </div>
          )
        ) : state === "failed" ? (
          <div ref={keepFocus} className={viewerStyles.fvFailed} role="alert">
            <ImageOff />
            <strong>无法预览这张图片</strong>
            <span>暂时无法生成或显示预览，下载后用其他应用打开。</span>
            <button type="button" className={viewerStyles.fvDownload} onClick={() => onDownload(entry)}>
              <Download />
              下载
            </button>
          </div>
        ) : (
          <>
            {state === "loading" && (
              <div className={viewerStyles.fvLoading} role="status">
                <span className={viewerStyles.fvSpinner} />
                正在载入 · {formatBytes(entry.sizeBytes)}
              </div>
            )}
            <img
              key={src}
              ref={image}
              className={state === "ready" ? viewerStyles.ready : ""}
              src={src}
              alt={entry.name}
              draggable={false}
              title={zoomed ? "点击适合窗口" : "点击查看实际大小"}
              onLoad={(event) => {
                if (image.current !== event.currentTarget) return;
                setState("ready");
                setSize({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight });
              }}
              onError={(event) => {
                if (image.current === event.currentTarget) setState("failed");
              }}
              onClick={() => setZoomed(!zoomed)}
            />
          </>
        )}
      </div>

      {many && !pdf && (
        <>
          <button
            type="button"
            className={`${viewerStyles.fvStep} ${viewerStyles.prev}`}
            ref={setPreviousPager}
            aria-label="上一个"
            title="上一个 (←)"
            onClick={() => step(-1)}
          >
            <ChevronLeft />
          </button>
          <button
            type="button"
            className={`${viewerStyles.fvStep} ${viewerStyles.next}`}
            ref={setNextPager}
            aria-label="下一个"
            title="下一个 (→)"
            onClick={() => step(1)}
          >
            <ChevronRight />
          </button>
        </>
      )}
      {many && pdf && (
        <nav className={viewerStyles.fvPager} aria-label="切换文件">
          <button type="button" ref={setPreviousPager} aria-label="上一个" onClick={() => step(-1)}>
            <ChevronLeft />
          </button>
          <span>
            {index + 1} / {entries.length}
          </span>
          <button type="button" ref={setNextPager} aria-label="下一个" onClick={() => step(1)}>
            <ChevronRight />
          </button>
        </nav>
      )}
    </div>
  );
}
