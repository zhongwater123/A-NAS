import { Pencil, Trash2 } from "lucide-react";
import { FormEvent, type KeyboardEvent, useEffect, useRef } from "react";

import type { FileEntry } from "../api.generated";
import { composing } from "../lib/keys";
import styles from "./files.module.css";

// DeleteDialog confirms moving items to the trash.
export function DeleteDialog({
  entries,
  busy,
  onCancel,
  onConfirm,
}: {
  entries: FileEntry[];
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <div className={styles.fileDialogBackdrop}>
      <section
        className={styles.fileConfirmDialog}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="file-delete-title"
      >
        <span className={styles.fileConfirmIcon}>
          <Trash2 />
        </span>
        <div>
          <h3 id="file-delete-title">移到回收站？</h3>
          <p>
            {entries.length === 1 ? `“${entries[0].name}”` : `选中的 ${entries.length} 个项目`}
            将移到回收站，可在 30 天内恢复。
          </p>
        </div>
        <div className={styles.fileConfirmActions}>
          <button disabled={busy} onClick={onCancel}>
            取消
          </button>
          {/* The items can come back from the trash for 30 days, so Delete and then Enter moves them, as on a computer. */}
          <button className={styles.dangerButton} disabled={busy} onClick={onConfirm} autoFocus>
            {busy ? "正在移动…" : "移到回收站"}
          </button>
        </div>
      </section>
    </div>
  );
}

// The part of a name a rename selects first: a file's name without its
// extension, as file managers do, so typing keeps ".jpg"; a folder's whole name.
function renameSelection(entry: FileEntry): [number, number] {
  const dot = entry.kind === "directory" ? -1 : entry.name.lastIndexOf(".");
  return [0, dot > 0 ? dot : entry.name.length];
}

// RenameError is why a rename failed. invalidName says the name itself was
// refused, by the name rules or the server's name errors (taken, too long,
// not portable), and marks the field; a lost connection or permission does not.
export interface RenameError {
  text: string;
  invalidName: boolean;
}

// RenameDialog asks for an item's new name. Its error shows in the dialog:
// the panel's banner is behind it. The name cannot change while it is being
// saved, so an error always belongs to the name in the field.
export function RenameDialog({
  entry,
  busy,
  error,
  onCancel,
  onEdit,
  onSubmit,
}: {
  entry: FileEntry;
  busy: boolean;
  error?: RenameError;
  onCancel: () => void;
  // The name changed after an error.
  onEdit: () => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    input.current?.focus();
    input.current?.setSelectionRange(...renameSelection(entry));
  }, [entry]);
  // After a failed save, typing goes back into the name, not the 保存 button:
  // every failure is a new error, so a second identical one refocuses too.
  useEffect(() => {
    if (error) input.current?.focus();
  }, [error]);
  const handleEscape = (event: KeyboardEvent<HTMLInputElement | HTMLButtonElement>) => {
    if (event.key !== "Escape") return;
    event.stopPropagation();
    if (event.defaultPrevented || composing(event.nativeEvent)) return;
    event.preventDefault();
    if (!busy) onCancel();
  };
  return (
    <div className={styles.fileDialogBackdrop}>
      <form className={styles.fileRenameDialog} aria-label={`重命名 ${entry.name}`} onSubmit={onSubmit}>
        <span>
          <Pencil />
        </span>
        <div>
          <h3>重命名</h3>
          <p>为“{entry.name}”输入新名称。</p>
          <input
            ref={input}
            name="name"
            aria-label="新名称"
            aria-invalid={error?.invalidName ? true : undefined}
            aria-describedby={error ? "file-rename-error" : undefined}
            defaultValue={entry.name}
            readOnly={busy}
            required
            onKeyDown={handleEscape}
            onChange={() => {
              if (error) onEdit();
            }}
          />
          {error && (
            <p className={styles.fileRenameError} id="file-rename-error" role="alert">
              {error.text}
            </p>
          )}
        </div>
        <footer>
          <button type="button" disabled={busy} onClick={onCancel} onKeyDown={handleEscape}>
            取消
          </button>
          <button className="primary" disabled={busy} onKeyDown={handleEscape}>
            保存
          </button>
        </footer>
      </form>
    </div>
  );
}
