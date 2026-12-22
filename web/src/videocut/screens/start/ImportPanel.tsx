import { Clapperboard, Download, Folder, HardDrive, Plus, Upload, X } from "lucide-react";
import { Dialog } from "radix-ui";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { carriesFiles, chooseFiles, type PickedFile, pickedFromDrop, pickedFromInput } from "../../../lib/pickedFiles";
import { isIOS } from "../../../lib/touch";
import type { Project } from "../../api/client";
import { useBeginWork, useLocalFiles } from "../../app/features";
import { inspectBatch, type Rejection } from "../../app/importBatch";
import { useNasImport } from "../../app/nas";
import { ACCEPT } from "../../lib/localRead";
import { messages as m } from "../../ui/messages";
import { nasText } from "../../ui/messages/nas";
import { useWindowRoot } from "../../ui/windowRoot";
import { NasPicker } from "./NasPicker";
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
  onNasAdded,
}: {
  onNasAdded?: () => void;
  work?: Project;
  trigger: ReactNode;
  recoverable?: ReadonlySet<string>;
  onAdd?: (files: File[], rejected: Rejection[], restored: File[]) => Promise<boolean>;
}) {
  const root = useWindowRoot();
  const folder = useRef<HTMLInputElement>(null);
  const version = useRef(0);
  const [nas, setNas] = useState(false);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [over, setOver] = useState(false);
  const [error, setError] = useState("");
  const [bad, setBad] = useState<Rejection[]>([]);
  const { creating } = useLocalFiles();
  const begin = useBeginWork();
  const importNas = useNasImport(work);
  const folders = "webkitdirectory" in HTMLInputElement.prototype && !isIOS() && !/Android/.test(navigator.userAgent);
  const change = (next: boolean) => {
    if (busy || creating) return;
    version.current++;
    setNas(false);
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
              if (!nas && !busy && !bad.length) setOver(true);
            }
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false);
          }}
          onDrop={(e) => {
            e.preventDefault();
            setOver(false);
            if (!nas && !busy && !bad.length && carriesFiles(e.dataTransfer))
              void take(
                pickedFromDrop(e.dataTransfer),
                Array.from(e.dataTransfer.items ?? []).filter((i) => i.kind === "file").length || undefined,
              );
          }}
        >
          <Dialog.Title>{bad.length ? m.noVideos : work ? m.appendVideo : m.importVideo}</Dialog.Title>
          {nas ? (
            <>
              <Dialog.Close className={styles.x} aria-label={m.close} disabled={busy}>
                <X size={20} />
              </Dialog.Close>
              <NasPicker
                work={work}
                recoverable={recoverable}
                onBack={() => setNas(false)}
                onPick={async (items) => {
                  setBusy(true);
                  try {
                    await importNas(items);
                    setOpen(false);
                    setNas(false);
                    onNasAdded?.();
                  } finally {
                    setBusy(false);
                  }
                }}
              />
            </>
          ) : bad.length ? (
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
              {!over && (
                <button
                  className={styles.nasSource}
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    version.current++;
                    setError("");
                    setNas(true);
                  }}
                >
                  <HardDrive size={17} />
                  {nasText.title}
                </button>
              )}
              <div className={styles.drop} data-over={over}>
                {over ? <Download size={52} aria-hidden="true" /> : <Upload size={52} aria-hidden="true" />}
                <strong>{over ? m.release : m.dropHere}</strong>
                <span>{over ? m.releaseHint : m.dropHint}</span>
                {!over && (
                  <div className={styles.actions}>
                    <button type="button" disabled={busy} onClick={choose}>
                      <Clapperboard size={17} />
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
      <div aria-hidden="true" className={styles.leftRibbon} />
      <div aria-hidden="true" className={styles.rightRibbon} />
      <div className={styles.intro}>
        <h1>
          Venus
          <svg className={styles.star} viewBox="0 0 60 60" aria-hidden="true">
            <path fill="currentColor" d="M30 0C34 21 39 26 60 30 39 34 34 39 30 60 26 39 21 34 0 30 21 26 26 21 30 0" />
          </svg>
        </h1>
        <p>{m.hero}</p>
        <Picker
          trigger={
            <button type="button" disabled={creating} className={styles.cta}>
              <Plus size={23} strokeWidth={1.8} />
              {m.importVideo}
            </button>
          }
        />
      </div>
    </section>
  );
}
