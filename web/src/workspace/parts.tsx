import { RotateCw, TriangleAlert } from "lucide-react";
import type { Ref } from "react";

import { errorCodeText, errorText } from "../api/errorMessages";
import type { Kit } from "./kit";
import { isHTML } from "./words";
import styles from "./workspace.module.css";

// Failed is a read that failed and the way to try it again.
export function Failed({
  error,
  onRetry,
  retrying = false,
  retryLabel = "重试",
}: {
  error: unknown;
  onRetry: () => void;
  retrying?: boolean;
  retryLabel?: string;
}) {
  return (
    <div className={styles.wsCentered}>
      <TriangleAlert className={styles.wsCenteredIcon} aria-hidden="true" />
      <p role="alert">{errorText(error, "workspace")}</p>
      <button type="button" className={styles.wsButton} disabled={retrying} onClick={onRetry}>
        <RotateCw size={15} aria-hidden="true" />
        {retryLabel}
      </button>
    </div>
  );
}

// acceptHTML keeps the files that can be uploaded as pages, and says so once
// when some cannot.
export function acceptHTML(files: File[], toast: Kit["toast"]): File[] {
  const pages = files.filter(isHTML);
  if (pages.length < files.length) toast({ text: "只能上传 .html 文件", tone: "error" });
  return pages;
}

// The service keeps a page of at most this many bytes that reads as UTF-8
// (internal/workspace MaxPageBytes and checkContent). Both sides' tests read
// internal/workspace/testdata/page-limit.json.
export const maxPageBytes = 20 << 20;

const said = (code: string) => errorCodeText(code, "workspace") ?? errorText(undefined);

// readPage reads a file as the service would take it as a page: the page to
// send, or why the service would refuse it, said before anything is sent and
// naming what to do. The page sent is the bytes checked, read once: the file
// is not read again, and a file changed since cannot slip past the check.
export async function readPage(file: File): Promise<{ page: File } | { refused: string }> {
  if (!file.size) return { refused: said("empty_page") };
  if (file.size > maxPageBytes) return { refused: said("request_too_large") };
  let bytes: ArrayBuffer;
  try {
    bytes = await file.arrayBuffer();
  } catch {
    // Moved, deleted or on a drive taken away since it was chosen.
    return { refused: said("file_unreadable") };
  }
  if (!isUTF8(bytes)) return { refused: said("not_utf8") };
  return { page: new File([bytes], file.name, { type: file.type, lastModified: file.lastModified }) };
}

// isUTF8 decodes a slice at a time, so that a 20 MB page is checked without
// a 20 MB string; the last call says whether the bytes end mid-character.
const slice = 1 << 20;
function isUTF8(bytes: ArrayBuffer): boolean {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  try {
    for (let at = 0; at < bytes.byteLength; at += slice) {
      decoder.decode(new Uint8Array(bytes, at, Math.min(slice, bytes.byteLength - at)), { stream: true });
    }
    decoder.decode();
    return true;
  } catch {
    return false;
  }
}

// HTMLPicker is the hidden input behind an upload button: one HTML file, or
// several when each becomes a page of its own.
export function HTMLPicker({
  ref,
  multiple = false,
  disabled,
  toast,
  onFiles,
}: {
  ref: Ref<HTMLInputElement>;
  multiple?: boolean;
  disabled?: boolean;
  toast: Kit["toast"];
  onFiles: (files: File[]) => void;
}) {
  return (
    <input
      ref={ref}
      type="file"
      accept=".html,.htm,text/html"
      multiple={multiple}
      hidden
      disabled={disabled}
      onChange={(event) => {
        const files = acceptHTML(Array.from(event.target.files ?? []), toast);
        event.target.value = "";
        if (files.length) onFiles(files);
      }}
    />
  );
}
