import { RotateCw, TriangleAlert } from "lucide-react";
import type { Ref } from "react";

import { errorText } from "../api/errorMessages";
import type { Kit } from "./kit";
import { isHTML } from "./words";
import styles from "./workspace.module.css";

// Failed is a read that failed and the way to try it again.
export function Failed({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  return (
    <div className={styles.wsCentered}>
      <TriangleAlert className={styles.wsCenteredIcon} aria-hidden="true" />
      <p>{errorText(error, "workspace")}</p>
      <button type="button" className={styles.wsButton} onClick={onRetry}>
        <RotateCw size={15} aria-hidden="true" />
        重试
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

// The service keeps a page of at most 20 MiB that reads as UTF-8
// (internal/workspace checkContent).
const maxPageBytes = 20 << 20;
const utf8 = new TextDecoder("utf-8", { fatal: true });

// refusal is why the service would refuse a file as a page, said before the
// file is sent and naming what to do; undefined when it would take it.
export async function refusal(file: File): Promise<string | undefined> {
  if (!file.size) return `“${file.name}”是空文件`;
  if (file.size > maxPageBytes) return `“${file.name}”超过 20 MB`;
  try {
    utf8.decode(await file.arrayBuffer());
  } catch {
    return `“${file.name}”不是 UTF-8 编码：在编辑器里另存为 UTF-8 再上传`;
  }
  return undefined;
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
