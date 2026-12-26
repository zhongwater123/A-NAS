import { CircleAlert, FolderPlus } from "lucide-react";
import { type FormEvent, type KeyboardEventHandler, useId, useState } from "react";

import { nameProblem } from "../lib/fileNames";
import styles from "./files.module.css";
import { messageOf } from "./model";

// NewFolderForm names a new folder above the list. What went wrong stays
// with the form: it clears as the name changes and leaves when the form
// closes, instead of staying over the folder after 取消.
export function NewFolderForm({
  busy,
  onKeyDown,
  onCreate,
  onCancel,
}: {
  busy: boolean;
  onKeyDown: KeyboardEventHandler<HTMLInputElement | HTMLButtonElement>;
  // onCreate makes the folder; what it throws is shown under the form.
  onCreate: (name: string, form: HTMLFormElement) => Promise<void>;
  onCancel: () => void;
}) {
  const [problem, setProblem] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const problemID = useId();
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || submitting) return;
    const name = String(new FormData(event.currentTarget).get("name"));
    const found = nameProblem(name);
    if (found) {
      setProblem(found);
      return;
    }
    setSubmitting(true);
    try {
      await onCreate(name, event.currentTarget);
    } catch (caught) {
      setProblem(messageOf(caught));
    } finally {
      setSubmitting(false);
    }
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
          readOnly={submitting}
          aria-invalid={problem ? true : undefined}
          aria-describedby={problem ? problemID : undefined}
          onKeyDown={onKeyDown}
          onChange={() => setProblem("")}
        />
        <button disabled={busy || submitting} onKeyDown={onKeyDown}>
          创建
        </button>
        <button type="button" onClick={onCancel} onKeyDown={onKeyDown}>
          取消
        </button>
      </form>
      {problem && (
        <div id={problemID} className={`${styles.statusBanner} ${styles.error}`} role="alert">
          <CircleAlert />
          {problem}
        </div>
      )}
    </>
  );
}
