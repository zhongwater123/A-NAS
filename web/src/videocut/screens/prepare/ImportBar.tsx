import { ArrowLeft, Pause, Play, TriangleAlert, X } from "lucide-react";
import { Dialog } from "radix-ui";
import { useEffect, useState } from "react";

import type { Project } from "../../api/client";
import { restoreExample } from "../../app/example";
import { useImportIssues, useLocalFiles, useProjectFiles } from "../../app/features";
import { batchProgress, type Rejection } from "../../app/importBatch";
import { localImport, projectFileKey } from "../../app/localImport";
import { useNav } from "../../app/nav";
import { usePreview } from "../../app/resources";
import { useRemoveWork } from "../../app/works";
import { ConfirmDialog } from "../../ui/ConfirmDialog";
import { messages as m } from "../../ui/messages";
import { useToast } from "../../ui/Toast";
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
  const [ask, setAsk] = useState<{ leave: boolean; paused: boolean }>();
  const [details, show] = useState(false);
  const [stopped, setStopped] = useState<readonly string[]>();
  const [dismissed, dismiss] = useState(false);
  const [again, setAgain] = useState(false);
  const [busy, setBusy] = useState(false);
  const [done, finish] = useState<typeof batch>();
  const nav = useNav();
  const toast = useToast();
  const song = usePreview("song");
  const root = useWindowRoot();
  const remove = useRemoveWork();
  const failed = work.files.filter((f) => f.readFailed);
  const retryable = failed.flatMap((f) => {
    const e = files.entryOf(f);
    return e?.state === "failed" ? [e.key] : [];
  });
  const problems: Rejection[] = [...issues.issues, ...failed.map((f) => ({ name: f.name, reason: "read" as const }))];
  const allFailed = (!active || busy) && !available && failed.length > 0 && !dismissed;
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
    setAsk({ leave, paused });
  }
  function cancel() {
    localImport.pause(work.id, Boolean(ask?.paused));
    setAsk(undefined);
  }
  async function stop() {
    if (busy) return;
    setBusy(true);
    try {
      if (!available && !ask?.leave) {
        await remove.mutateAsync(work.id);
        goBack();
        return;
      }
      if (!available && ask?.leave) {
        localImport.pause(work.id, false);
        goBack();
        return;
      }
      for (const file of pending) {
        if (!(await files.skip(file.id, projectFileKey(file)))) return;
      }
      setStopped(batch?.keys);
      if (ask?.leave) goBack();
    } catch {
      toast(m.removeFailed);
    } finally {
      setBusy(false);
      setAsk(undefined);
      localImport.pause(work.id, false);
    }
  }
  async function retry() {
    if (busy || active) return;
    setBusy(true);
    show(false);
    setAgain(false);
    localImport.beginRetry(work.id, retryable);
    try {
      const results = await Promise.all(retryable.map((key) => files.retry(key)));
      setAgain(results.every((ok) => !ok));
    } finally {
      setBusy(false);
    }
  }
  async function ignore() {
    if (busy) return;
    setBusy(true);
    try {
      if (available) for (const f of failed) if (!(await files.skip(f.id, projectFileKey(f)))) return;
      issues.clear();
      show(false);
    } finally {
      setBusy(false);
    }
  }
  const pauseText = paused ? m.resumeReading : m.pauseReading;
  const completed = batch && done !== batch && !active;
  return (
    <>
      <header className={styles.bar}>
        <button type="button" aria-label={m.back} onClick={() => request(true)}>
          <ArrowLeft size={20} />
        </button>
        <h1>Venus</h1>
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
      {allFailed && (
        <section className={styles.failed}>
          <h2>{m.allFailed}</h2>
          <p>{m.batchReady(0, failed.length)}</p>
          <Failures items={problems} />
          {(again || !retryable.length) && <p>{m.stillFailed(failed.length)}</p>}
          <div className={shared.actions}>
            <button type="button" disabled={busy || !retryable.length} onClick={() => void retry()}>
              {busy ? m.retryingImport : m.retryImport}
            </button>
            <button type="button" onClick={() => dismiss(true)}>
              {m.backPrepare}
            </button>
          </div>
        </section>
      )}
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
            {active && <p>{m.afterImport}</p>}
            <div className={shared.actions}>
              {retryable.length > 0 && (
                <button type="button" disabled={busy || active} onClick={() => void retry()}>
                  {m.retryFiles(retryable.length)}
                </button>
              )}
              <Picker
                work={work}
                trigger={
                  <button type="button" disabled={busy || active}>
                    {m.chooseAgain}
                  </button>
                }
                onAdd={async (chosen, rejected) => {
                  const result = await files.add(chosen);
                  if (!result?.keys.length) return false;
                  issues.add(rejected);
                  show(false);
                  return true;
                }}
              />
              <button type="button" disabled={busy} onClick={() => void ignore()}>
                {m.ignoreFiles}
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}
