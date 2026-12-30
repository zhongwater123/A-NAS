import { CircleAlert, FolderPlus } from "lucide-react";
import { type FormEvent, type KeyboardEventHandler, useId, useState } from "react";

import { rereadLabel, type WriteFailure } from "../api/unanswered";
import { nameProblem } from "../lib/fileNames";
import styles from "./files.module.css";

// NewFolderForm names a new folder above the list. What went wrong stays
// with the form: it clears as the name changes and leaves when the form
// closes, instead of staying over the folder after 取消.
export function NewFolderForm({
  busy,
  onKeyDown,
  onCreate,
  onReread,
  onCancel,
}: {
  busy: boolean;
  onKeyDown: KeyboardEventHandler<HTMLInputElement | HTMLButtonElement>;
  // onCreate makes the folder; the failure it returns is shown under the form.
  onCreate: (name: string, form: HTMLFormElement) => Promise<WriteFailure | undefined>;
  onReread: () => void;
  onCancel: () => void;
}) {
  const [problem, setProblem] = useState<WriteFailure>();
  const problemID = useId();
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const name = String(new FormData(event.currentTarget).get("name"));
    const found = nameProblem(name);
    setProblem(found ? { text: found, stale: false } : await onCreate(name, event.currentTarget));
  };
  return (
    <>
      <form className={styles.fileCreateForm} aria-label="新建文件夹" onSubmit={(event) => void submit(event)}>
        <FolderPlus />
        <input
          autoFocus
          name="name"
          aria-label="新文件夹名称"
          placeholder="输入文件夹名称"
          required
          aria-invalid={problem ? true : undefined}
          aria-describedby={problem ? problemID : undefined}
          onKeyDown={onKeyDown}
          onChange={() => setProblem(undefined)}
        />
        <button disabled={busy} onKeyDown={onKeyDown}>
          创建
        </button>
        <button type="button" onClick={onCancel} onKeyDown={onKeyDown}>
          取消
        </button>
      </form>
      {problem && (
        <div id={problemID} className={`${styles.statusBanner} ${styles.error} ${styles.readError}`} role="alert">
          <CircleAlert />
          {problem.text}
          {problem.stale && (
            <button
              type="button"
              onClick={() => {
                setProblem(undefined);
                onReread();
              }}
            >
              {rereadLabel}
            </button>
          )}
        </div>
      )}
    </>
  );
}
