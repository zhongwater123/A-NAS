import { ArrowLeft, Pause, Play, TriangleAlert, X } from "lucide-react";
import { Dialog } from "radix-ui";
import { useEffect, useState } from "react";

import type { Project } from "../../api/client";
import { restoreExample } from "../../app/example";
import { useImportIssues, useLocalFiles, useProjectFiles, useSelection } from "../../app/features";
import { batchProgress, type Rejection } from "../../app/importBatch";
import { keyOf, localImport, projectFileKey } from "../../app/localImport";
import { useNav } from "../../app/nav";
import { useOffline } from "../../app/network";
import { usePreview } from "../../app/resources";
import { ConfirmDialog } from "../../ui/ConfirmDialog";
import { messages as m } from "../../ui/messages";
import { useToast } from "../../ui/Toast";
import { VenusMark } from "../../ui/VenusMark";
import { useWindowRoot } from "../../ui/windowRoot";
import { Failures, Picker } from "../start/ImportPanel";
import shared from "../start/start.module.css";
import { RecoverFiles } from "./ImportStatus";
import styles from "./import.module.css";

export function ImportBar({ work }: { work: Project }) {
  const files = useProjectFiles(work);
  const { batches, entries } = useLocalFiles();
  const issues = useImportIssues(work.id);
  const batch = batches.get(work.id);
  const { pending, ready, total, percent, estimate } = batchProgress(work, batch, entries);
  const active = Boolean(batch && pending.length);
  const paused = Boolean(batch?.paused);
  const available = work.files.filter((f) => f.read && !f.readFailed).length;
  const [ask, setAsk] = useState<{ leave: boolean; paused: boolean; files: Project["files"] }>();
  const [details, show] = useState(false);
  const [stopped, setStopped] = useState<readonly string[]>();
  const [again, setAgain] = useState(false);
  const [action, setAction] = useState<"retry" | "remove">();
  const busy = action !== undefined;
  const [done, finish] = useState<typeof batch>();
  const nav = useNav();
  const toast = useToast();
  const song = usePreview("song");
  const root = useWindowRoot();
  const failed = work.files.filter((f) => f.readFailed);
  const protectedFiles = failed.filter((f) => f.starred);
  const selection = useSelection(work.id);
  const protectedNotice = protectedFiles.length > 0 && (
    <>
      <p>{m.missingStarOriginal}</p>
      {protectedFiles.map((file) => (
        <button
          key={file.id}
          type="button"
          disabled={busy || selection.saving}
          onClick={() =>
            void selection.change([{ fileId: file.id, starred: false }]).then((saved) => {
              if (saved) toast(m.starRemoved);
            })
          }
        >
          {m.unstarMissing(file.name)}
        </button>
      ))}
    </>
  );
  const offline = useOffline(work.id);
  const reportPending = failed.some((f) => files.entryOf(f)?.state === "read");
  const retryable = failed.flatMap((f) => {
    const e = files.entryOf(f);
    return e?.state === "failed" || e?.state === "read" ? [e.key] : [];
  });
  const problems: Rejection[] = [...issues.issues, ...failed.map((f) => ({ name: f.name, reason: "read" as const }))];
  const allFailed = (!active || action === "retry") && !available && failed.length > 0;
  useEffect(() => {
    const controller = new AbortController();
    void restoreExample(work, controller.signal).catch(() => {});
    return () => controller.abort();
  }, [work]);
  useEffect(() => {
    if (!batch || active) return;
    const timer = setTimeout(() => finish(batch), 2000);
    return () => clearTimeout(timer);
  }, [active, batch]);
  function goBack() {
    song.stop();
    nav.toStart();
  }
  function request(leave: boolean) {
    if (!active) {
      if (leave) goBack();
      return;
    }
    localImport.pause(work.id, true);
    const keys = new Set(batch?.keys);
    setAsk({
      leave,
      paused,
      files: work.files.filter((f) => keys.has(projectFileKey(f)) && !f.starred && (!f.read || f.readFailed)),
    });
  }
  function cancel() {
    localImport.pause(work.id, Boolean(ask?.paused));
    setAsk(undefined);
  }
  async function stop() {
    if (busy || !ask) return;
    setAction("remove");
    try {
      if (ask.leave && !available) {
        goBack();
        return;
      }
      const left = await files.cancelBatch(ask.files);
      if (!left) {
        song.stop();
        return;
      }
      setStopped(batch?.keys);
      if (ask.leave) goBack();
    } catch {
      toast(m.removeFailed);
    } finally {
      setAction(undefined);
      setAsk(undefined);
      localImport.pause(work.id, false);
    }
  }
  async function retry() {
    if (busy || active) return;
    setAction("retry");
    setAgain(false);
    localImport.beginRetry(work.id, retryable);
    try {
      const results = await Promise.all(retryable.map((key) => files.retry(key)));
      setAgain(results.every((ok) => !ok));
      show(false);
    } finally {
      setAction(undefined);
    }
  }
  async function ignore() {
    if (busy) return;
    setAction("remove");
    try {
      // During import only dismiss failures already shown to the user.
      // Once settled, clear even a full batch with one project update.
      for (const f of active ? failed : failed.slice(0, 1)) {
        if ((await files.skip(f.id, projectFileKey(f), !active)) !== "skipped") return;
      }
      issues.clear();
      show(false);
    } finally {
      setAction(undefined);
    }
  }
  const pauseText = paused ? m.resumeReading : m.pauseReading;
  const completed = batch && total > 0 && done !== batch && !active;
  return (
    <>
      <header className={styles.bar}>
        <button type="button" aria-label={m.back} onClick={() => request(true)}>
          <ArrowLeft size={18} />
        </button>
        <h1>
          <button type="button" onClick={() => request(true)}>
            <VenusMark />
          </button>
        </h1>
        {active && (
          <>
            <strong data-paused={paused}>
              {paused ? m.batchPaused : m.batchReading}
              {percent === undefined ? "" : " " + percent + "%"}
            </strong>
            <span>
              {m.batchReady(ready, total)}
              {estimate && <span className={styles.eta}>{" · " + m.etaBatch(estimate)}</span>}
            </span>
            <button
              type="button"
              title={pauseText}
              aria-label={pauseText}
              onClick={() => localImport.pause(work.id, !paused)}
            >
              {paused ? <Play size={16} /> : <Pause size={16} />}
            </button>
            <button type="button" title={m.cancelReading} aria-label={m.cancelReading} onClick={() => request(false)}>
              <X size={17} />
            </button>
          </>
        )}
        {completed && (
          <strong role="status">
            {stopped && stopped === batch?.keys
              ? m.stoppedImport(available)
              : ready
                ? "✓ " + m.batchDone(ready)
                : m.batchFailed}
          </strong>
        )}
        {(active || completed) && (
          <div className={styles.line} data-paused={paused} data-done={!active}>
            <div style={{ width: (percent ?? 0) + "%" }} />
          </div>
        )}
        {problems.length > 0 && (
          <button
            type="button"
            className={styles.warning}
            onClick={() => show(true)}
            aria-label={m.unimported(problems.length) + " " + m.inspectFiles}
          >
            <TriangleAlert size={15} />
            <span>
              {m.unimported(problems.length)}　{m.inspectFiles}
            </span>
            <b>{problems.length}</b>
          </button>
        )}
        <RecoverFiles work={work} />
      </header>
      {ask && (
        <ConfirmDialog
          title={ask.leave ? m.leaveQuestion : m.cancelQuestion}
          message={ask.leave ? m.leavingImport : available ? m.cancelKeep(available) : m.cancelEmpty}
          confirm={ask.leave ? m.leaveAnyway : m.cancelReading}
          cancel={ask.leave ? m.stayHere : m.resumeReading}
          onConfirm={() => void stop()}
          onCancel={() => {
            if (!busy) cancel();
          }}
        />
      )}
      <Dialog.Root open={allFailed}>
        <Dialog.Portal container={root?.current}>
          <Dialog.Content
            className={styles.failed}
            onEscapeKeyDown={(e) => e.preventDefault()}
            onInteractOutside={(e) => e.preventDefault()}
          >
            <Dialog.Title>{m.allFailed}</Dialog.Title>
            <Dialog.Description>{m.batchReady(0, failed.length)}</Dialog.Description>
            <Failures items={problems} />
            {protectedNotice}
            {offline || (reportPending && !busy) ? (
              <p>{m.importConnection}</p>
            ) : (
              (again || !retryable.length) && <p>{m.stillFailed(failed.length)}</p>
            )}
            <div className={shared.actions}>
              <button type="button" disabled={busy || !retryable.length} onClick={() => void retry()}>
                {action === "retry" ? m.retryingImport : m.retryImport}
              </button>
              <button type="button" disabled={busy || protectedFiles.length > 0} onClick={() => void ignore()}>
                {m.backPrepare}
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
      <Dialog.Root open={details && !allFailed} onOpenChange={show}>
        <Dialog.Portal container={root?.current}>
          <Dialog.Overlay className={shared.shade} />
          <Dialog.Content className={shared.modal}>
            <Dialog.Title>{m.unimported(problems.length)}</Dialog.Title>
            <Dialog.Close className={shared.x} aria-label={m.close}>
              <X size={18} />
            </Dialog.Close>
            <Dialog.Description>{m.batchDone(available)}</Dialog.Description>
            <Failures items={problems} />
            {protectedNotice}
            {active && <p>{m.afterImport}</p>}
            {!active && (offline || reportPending) && <p>{m.importConnection}</p>}
            <div className={shared.actions}>
              {(retryable.length > 0 || action === "retry") && (
                <button type="button" disabled={busy || active} onClick={() => void retry()}>
                  {action === "retry" ? m.retryingImport : m.retryFiles(retryable.length)}
                </button>
              )}
              <Picker
                work={work}
                onNasAdded={() => show(false)}
                recoverable={new Set(failed.filter((f) => !files.entryOf(f)).map(projectFileKey))}
                trigger={
                  <button type="button" disabled={busy || active}>
                    {m.chooseAgain}
                  </button>
                }
                onAdd={async (chosen, rejected, restored) => {
                  const added = chosen.length ? await files.add(chosen) : undefined;
                  if (chosen.length && !added?.keys.length) return false;
                  if (restored.length) {
                    localImport.beginRetry(work.id, [
                      ...(added?.keys ?? []),
                      ...restored.map((file) => keyOf(file, file.lastModified)),
                    ]);
                    files.rechoose(restored);
                  }
                  issues.add(rejected);
                  show(false);
                  return true;
                }}
              />
              <button type="button" disabled={busy || protectedFiles.length > 0} onClick={() => void ignore()}>
                {m.ignoreFiles}
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}
