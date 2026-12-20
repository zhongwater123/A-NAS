import { ChevronLeft, Sparkles } from "lucide-react";
import { useEffect, useState } from "react";

import type { Project } from "../../api/client";
import { useGenerate, useUploadingHere, useUploadStall } from "../../app/features";
import { useNav } from "../../app/nav";
import { useOffline } from "../../app/network";
import { useIncreasing, useUploadEstimate } from "../../app/refinement";
import { venusUpload } from "../../app/venusUpload";
import { useWork } from "../../app/works";
import { failureReason } from "../../lib/words";
import { ConfirmDialog } from "../../ui/ConfirmDialog";
import { messages as m } from "../../ui/messages";
import { filmText as t } from "../../ui/messages/refine";
import s from "./refine.module.css";
import { SongReplaced } from "./SongReplaced";

const photos = [4, 1, 2, 3, 7];
export function Generation({ work, opening = false }: { work: Project; opening?: boolean }) {
  const nav = useNav();
  const generate = useGenerate(work.id);
  const query = useWork(work.id, false);
  const local = useUploadingHere(work.id);
  const uploading = work.state === "uploading" || work.state === "upload_interrupted";
  const failed = work.state === "failed";
  const [leaving, setLeaving] = useState(false);
  const [tried, setTried] = useState(false);
  const offline = useOffline(work.id);
  const disconnected = query.isError || offline;
  if (tried && !disconnected) setTried(false);
  if (leaving && (!uploading || !local)) setLeaving(false);
  const stay = uploading && local;
  useEffect(() => {
    if (!stay) {
      return;
    }
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [stay]);
  const back = () => (stay ? setLeaving(true) : nav.toStart());
  return (
    <section className={s.generation}>
      <header className={s.header}>
        <button type="button" aria-label={m.back} onClick={back}>
          <ChevronLeft />
          Venus
        </button>
        <h1>{t.making}</h1>
        {!stay && !failed && (
          <button type="button" onClick={nav.toStart}>
            {t.works}
          </button>
        )}
      </header>
      <div className={s.center}>
        <div className={s.fan}>
          {photos.map((id) => (
            <img key={id} src={`/assets/venus/cover-${id}.webp`} alt="" />
          ))}
        </div>
        <h2 role="status">
          {!failed && !disconnected && <Sparkles aria-hidden="true" />}
          {failed
            ? t.failed
            : disconnected
              ? tried
                ? t.retry
                : offline
                  ? t.disconnected
                  : t.timeout
              : uploading
                ? t.upload
                : t.generating}
        </h2>
        {failed ? (
          <>
            {work.failure && (
              <p>
                {failureReason(work.failure)} {work.failure.cause && m.failureCause[work.failure.cause]}
              </p>
            )}
            <div className={s.actions}>
              <button type="button" disabled={generate.starting} onClick={() => void generate.prepare()}>
                {t.prepare}
              </button>
              <button
                type="button"
                className={s.primary}
                disabled={generate.starting}
                onClick={() => void generate.retry()}
              >
                {t.again}
              </button>
            </div>
          </>
        ) : (
          <>
            <Progress
              key={uploading ? "upload" : "generate"}
              work={work}
              uploading={uploading}
              stay={stay}
              halted={disconnected || opening}
            />
            {disconnected && (
              <button
                type="button"
                disabled={query.isFetching}
                onClick={() => void query.refetch({ cancelRefetch: false }).then(({ isError }) => setTried(isError))}
              >
                {t.reconnect}
              </button>
            )}
            <SongReplaced work={work} />
          </>
        )}
      </div>
      {leaving && stay && (
        <ConfirmDialog
          title={t.leave}
          message={t.leaveCopy}
          confirm={t.leaveNow}
          cancel={t.stayHere}
          onCancel={() => setLeaving(false)}
          onConfirm={() => {
            void venusUpload.leave(work.id);
            nav.toStart();
          }}
        />
      )}
    </section>
  );
}

function Progress({
  work,
  uploading,
  stay,
  halted,
}: {
  work: Project;
  uploading: boolean;
  stay: boolean;
  halted: boolean;
}) {
  const upload = useUploadEstimate(work);
  const stall = useUploadStall(work.id);
  const p = work.progress;
  const percent = useIncreasing(uploading ? upload.percent : p.percent);
  const secs = uploading ? upload.seconds : p.remainingSeconds;
  const estimate =
    halted || stall
      ? null
      : !uploading && p.slow
        ? t.slow
        : secs
          ? t.eta(secs)
          : uploading
            ? t.estimating
            : percent !== undefined
              ? m.makingPercent(percent)
              : work.state === "queued"
                ? m.queued
                : null;
  return (
    <>
      <div className={s.progressInfo}>
        <strong data-ok={!stay}>{stay ? t.stay : uploading ? m.makingBars.upload : t.canLeave}</strong>
        <span>{estimate}</span>
      </div>
      <div
        className={s.track}
        role="progressbar"
        aria-label={uploading ? t.upload : t.generating}
        aria-valuenow={percent}
      >
        <span data-moving={percent === undefined && !halted} style={{ width: `${percent ?? 32}%` }} />
      </div>
    </>
  );
}
