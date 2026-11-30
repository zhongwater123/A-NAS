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
