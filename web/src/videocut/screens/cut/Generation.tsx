import { CircleAlert, Clapperboard, Music2, RotateCcw, ShieldCheck, SlidersHorizontal, Sparkles } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import type { Project } from "../../api/client";
import { useGenerate, useUpload, useUploadingHere, useUploadStall } from "../../app/features";
import { useGenerationProgress } from "../../app/generationProgress";
import { useNav } from "../../app/nav";
import { useOffline } from "../../app/network";
import { useUploadEstimate } from "../../app/refinement";
import { venusUpload } from "../../app/venusUpload";
import { useWork } from "../../app/works";
import { failureReason } from "../../lib/words";
import { ConfirmDialog } from "../../ui/ConfirmDialog";
import { messages as m } from "../../ui/messages";
import { filmText as t } from "../../ui/messages/refine";
import { VenusStar } from "../../ui/VenusMark";
import s from "./refine.module.css";
import { SongReplaced } from "./SongReplaced";
import { StudioHeader } from "./StudioHeader";

const photos = [4, 1, 2, 3, 7];
export function Generation({
  work,
  opening = false,
  retryPicture,
}: {
  work: Project;
  opening?: boolean;
  retryPicture?: () => void;
}) {
  const nav = useNav();
  const generate = useGenerate(work.id);
  const query = useWork(work.id, false);
  const local = useUploadingHere(work.id);
  const uploading = work.state === "uploading" || work.state === "upload_interrupted";
  const failed = work.state === "failed";
  const [leaving, setLeaving] = useState(false);
  const [tried, setTried] = useState(false);
  const offline = useOffline(work.id);
  const { state } = useUpload(work);
  const [stale, setStale] = useState<number>();
  if (offline && stale !== query.dataUpdatedAt) setStale(query.dataUpdatedAt);
  const disconnected =
    query.isError || offline || stale === query.dataUpdatedAt || (uploading && local && !!state?.failure);
  const [connecting, setConnecting] = useState(false);
  const inFlight = useRef(false);
  const reconnect = async () => {
    if (inFlight.current) return;
    if (!navigator.onLine) {
      setTried(true);
      return;
    }
    inFlight.current = true;
    setConnecting(true);
    try {
      const result = await query.refetch({ cancelRefetch: false });
      if (local && !result.isError && result.data?.state === "uploading") await venusUpload.retry(work.id);
      setTried(result.isError || Boolean(venusUpload.getSnapshot()[work.id]?.failure));
    } finally {
      inFlight.current = false;
      setConnecting(false);
    }
  };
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
  const { song, aspect, filmDuration } = work.settings;
  if (failed)
    return (
      <section className={`${s.scene} ${s.generation}`}>
        <StudioHeader back={back}>{t.failedStage}</StudioHeader>
        <div className={s.failure}>
          <div className={s.stack} aria-hidden="true">
            {[1, 3, 2].map((id) => (
              <img key={id} src={`/assets/venus/cover-${id}.webp`} alt="" />
            ))}
            <span>
              <Sparkles />
              <b>!</b>
            </span>
          </div>
          <div>
            <div className={s.warning}>
              <CircleAlert size={16} />
              {t.issue}
            </div>
            <h2 role="status">{t.failed}</h2>
            {work.failure && (
              <p>
                {failureReason(work.failure)} {work.failure.cause && m.failureCause[work.failure.cause]}
              </p>
            )}
            <dl>
              <div>
                <dt>
                  <Clapperboard size={16} />
                  {t.footage}
                </dt>
                <dd>{t.videos(work.files.filter((file) => file.selected).length)}</dd>
              </div>
              {song && (
                <div>
                  <dt>
                    <Music2 size={16} />
                    {t.track}
                  </dt>
                  <dd>{song.title}</dd>
                </div>
              )}
              <div>
                <dt>
                  <SlidersHorizontal size={16} />
                  {t.config}
                </dt>
                <dd>
                  {filmDuration ? t.approx(filmDuration) : null}
                  {aspect}
                </dd>
              </div>
            </dl>
            <small>
              <ShieldCheck size={16} />
              {t.saved}
            </small>
            <div className={s.actions}>
              <button
                type="button"
                className={s.primary}
                disabled={generate.starting}
                onClick={() => void generate.retry()}
              >
                <RotateCcw size={15} />
                {t.again}
              </button>
              <button type="button" disabled={generate.starting} onClick={() => void generate.prepare()}>
                {t.prepare}
              </button>
            </div>
          </div>
        </div>
      </section>
    );
  return (
    <section className={s.generation}>
      <StudioHeader stage={2} back={back}>
        {!uploading && (
          <button type="button" onClick={nav.toStart}>
            {t.works}
          </button>
        )}
      </StudioHeader>
      <div className={s.canvas}>
        <div className={s.center}>
          <div className={s.fan}>
            {photos.map((id) => (
              <img key={id} src={`/assets/venus/cover-${id}.webp`} alt="" />
            ))}
          </div>
          <h2 role="status">
            {!disconnected && <VenusStar />}
            {disconnected
              ? uploading
                ? t.offlineUpload
                : tried
                  ? t.retry
                  : offline
                    ? t.disconnected
                    : t.timeout
              : uploading
                ? t.upload
                : work.progress.stage
                  ? m.makingStage[work.progress.stage]
                  : t.generating}
          </h2>
          <Progress
            key={uploading ? "upload" : "generate"}
            work={work}
            uploading={uploading}
            stay={stay}
            halted={disconnected || opening}
            disconnected={disconnected}
          />
          {disconnected && (
            <div className={s.reconnect}>
              <button type="button" className={s.primary} onClick={() => void reconnect()} disabled={connecting}>
                {connecting ? t.connecting : uploading ? m.retry : t.reconnect}
              </button>
            </div>
          )}
          {!disconnected && retryPicture && (
            <div className={s.reconnect}>
              <span role="status">{t.firstFrameFailed}</span>
              <button type="button" className={s.primary} onClick={retryPicture}>
                {m.retry}
              </button>
            </div>
          )}
          <SongReplaced work={work} />
        </div>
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
  disconnected,
}: {
  work: Project;
  uploading: boolean;
  stay: boolean;
  halted: boolean;
  disconnected: boolean;
}) {
  const upload = useUploadEstimate(work);
  const stall = useUploadStall(work.id);
  const p = work.progress;
  const actual = uploading ? upload.percent : p.percent;
  const estimated = uploading ? upload.seconds : p.remainingSeconds;
  const { percent, left } = useGenerationProgress({
    actual,
    seconds: estimated,
    halted: halted || Boolean(stall),
    slow: !uploading && p.slow,
    uploading,
  });
  const amount = Math.floor(percent);
  const estimate = disconnected
    ? t.offline
    : halted || stall
      ? null
      : !uploading && (p.slow || left === 0)
        ? t.slow
        : left !== undefined
          ? t.eta(left)
          : uploading
            ? t.estimating
            : actual !== undefined
              ? m.makingPercent(amount)
              : work.state === "queued"
                ? m.queued
                : null;
  return (
    <>
      <div className={s.progressInfo}>
        <strong data-ok={!stay}>
          {stay ? t.stay : uploading ? t.confirming : disconnected ? t.later : t.canLeave}
        </strong>
        <span>{estimate}</span>
      </div>
      <div
        className={s.track}
        role="progressbar"
        aria-label={uploading ? t.upload : t.generating}
        aria-valuenow={amount}
      >
        <span data-halted={disconnected} style={{ width: `${percent}%` }} />
      </div>
    </>
  );
}
