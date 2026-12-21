import { ArrowDownToLine, Film, Folder, Upload, X } from "lucide-react";
import { Dialog } from "radix-ui";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { carriesFiles, chooseFiles, type PickedFile, pickedFromDrop, pickedFromInput } from "../../../lib/pickedFiles";
import { isIOS } from "../../../lib/touch";
import type { Project } from "../../api/client";
import { useBeginWork, useLocalFiles } from "../../app/features";
import { inspectBatch, type Rejection } from "../../app/importBatch";
import { ACCEPT } from "../../lib/localRead";
import { messages as m } from "../../ui/messages";
import { useWindowRoot } from "../../ui/windowRoot";
import styles from "./start.module.css";

export function Failures({ items }: { items: Rejection[] }) {
  return (
    <ul className={styles.errors}>
      {items.map(({ name, reason }, i) => (
        <li key={name + reason + String(i)}>
          <span>{name}</span>
          <span>{m.reasons[reason]}</span>
        </li>
      ))}
    </ul>
  );
}

export function Picker({
  work,
  trigger,
  recoverable,
  onAdd,
}: {
  work?: Project;
  trigger: ReactNode;
  recoverable?: ReadonlySet<string>;
  onAdd?: (files: File[], rejected: Rejection[], restored: File[]) => Promise<boolean>;
}) {
  const root = useWindowRoot();
  const folder = useRef<HTMLInputElement>(null);
  const version = useRef(0);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [over, setOver] = useState(false);
  const [error, setError] = useState("");
  const [bad, setBad] = useState<Rejection[]>([]);
  const { creating } = useLocalFiles();
  const begin = useBeginWork();
  const folders = "webkitdirectory" in HTMLInputElement.prototype && !isIOS() && !/Android/.test(navigator.userAgent);
  const change = (next: boolean) => {
    if (busy || creating) return;
    version.current++;
    setError("");
    setBad([]);
    setOver(false);
    setOpen(next);
  };
  useEffect(
    () => () => {
      version.current++;
    },
    [],
  );
  async function take(items: Promise<PickedFile[]> | PickedFile[], roots?: number) {
    const scan = ++version.current;
    setError("");
    try {
      const picked = await items;
      if (scan !== version.current) return;
      const { files, restored, folderName, rejected, over } = inspectBatch(picked, work, roots, recoverable);
      if (over) return setError(m.tooMany(files.length, work?.fileCount ?? 0));
      if (!files.length && !restored.length) {
        if (rejected.length) setBad(rejected);
        else
          setError(
            !picked.length ||
              picked.every(
                (i) => i.directories.length && !i.file.type.startsWith("video/") && !/\.(mp4|mov)$/i.test(i.file.name),
              )
              ? m.emptyFolder
              : m.chosenAlready,
          );
        return;
      }
      setBusy(true);
      if (onAdd) {
        if (!(await onAdd(files, rejected, restored))) return setError(m.addFailed);
      } else await begin(files, folderName, rejected);
      setOpen(false);
    } catch {
      if (version.current === scan) setError(m.addFailed);
    } finally {
      if (version.current === scan) setBusy(false);
    }
  }
  function choose() {
    const scan = version.current;
    chooseFiles({ accept: ACCEPT, multiple: true }, (files) => {
      if (scan === version.current) void take(files.map((file) => ({ file, directories: [] })));
    });
  }
  return (
    <Dialog.Root open={open} onOpenChange={change}>
      <Dialog.Trigger asChild>{trigger}</Dialog.Trigger>
      <Dialog.Portal container={root?.current}>
        <Dialog.Overlay className={styles.shade} />
        <Dialog.Content
          className={styles.modal}
          aria-describedby={undefined}
          onDragOver={(e) => {
            if (carriesFiles(e.dataTransfer)) {
              e.preventDefault();
              if (!busy && !bad.length) setOver(true);
            }
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false);
          }}
          onDrop={(e) => {
            e.preventDefault();
            setOver(false);
            if (!busy && !bad.length && carriesFiles(e.dataTransfer))
              void take(
                pickedFromDrop(e.dataTransfer),
                Array.from(e.dataTransfer.items ?? []).filter((i) => i.kind === "file").length || undefined,
              );
          }}
        >
          <Dialog.Title>{bad.length ? m.noVideos : work ? m.appendVideo : m.importVideo}</Dialog.Title>
          {bad.length ? (
            <>
              <Failures items={bad} />
              <div className={styles.actions}>
                <button type="button" onClick={() => setBad([])}>
                  {m.chooseNew}
                </button>
                <Dialog.Close>{m.cancel}</Dialog.Close>
              </div>
            </>
          ) : (
            <>
              <Dialog.Close className={styles.x} aria-label={m.close} disabled={busy}>
                <X size={20} />
              </Dialog.Close>
              <div className={styles.drop} data-over={over}>
                {over ? <ArrowDownToLine size={40} /> : <Upload size={44} />}
                <strong>{over ? m.release : m.dropHere}</strong>
                <span>{over ? m.releaseHint : m.dropHint}</span>
                {!over && (
                  <div className={styles.actions}>
                    <button type="button" disabled={busy} onClick={choose}>
                      <Film size={17} />
                      {m.chooseVideos}
                    </button>
                    {folders && (
                      <button type="button" disabled={busy} onClick={() => folder.current?.click()}>
                        <Folder size={17} />
                        {m.chooseFolder}
                      </button>
                    )}
                  </div>
                )}
              </div>
              {folders && (
                <input
                  type="file"
                  multiple
                  hidden
                  aria-label={m.chooseFolder}
                  ref={(el) => {
                    folder.current = el;
                    el?.setAttribute("webkitdirectory", "");
                  }}
                  onChange={(e) => {
                    const picked = pickedFromInput(e.target.files);
                    e.target.value = "";
                    if (picked.length) void take(picked);
                  }}
                />
              )}
              <p>{m.limits}</p>
              {error && <p role="alert">{error}</p>}
            </>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function ImportPanel() {
  const { creating } = useLocalFiles();
  return (
    <section className={styles.hero} aria-label="Venus">
      {[0, 1].map((side) => (
        <div key={side} aria-hidden="true" className={styles.strip}>
          {[1, 2, 3, 4].map((i) => (
            <img key={i} alt="" draggable={false} src={"/assets/venus/cover-" + (i + 4 * side) + ".webp"} />
          ))}
        </div>
      ))}
      <div className={styles.intro}>
        <h1>Venus</h1>
        <p>{m.hero}</p>
        <Picker
          trigger={
            <button type="button" disabled={creating} className={styles.cta}>
              <Upload size={20} />
              {m.importVideo}
            </button>
          }
        />
      </div>
    </section>
  );
}
