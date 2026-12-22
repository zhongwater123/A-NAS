import { CircleCheck, Clapperboard, Download } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import type { Project, Timeline } from "../../api/client";
import { useCut, useCutStore } from "../../app/cutStore";
import { exportFailureText } from "../../app/events";
import { useExport } from "../../app/features";
import { downloadTold, frameURL } from "../../app/media";
import { filmClock } from "../../lib/time";
import { messages as m } from "../../ui/messages";
import { filmText as t } from "../../ui/messages/refine";
import { useToast } from "../../ui/Toast";
import s from "./refine.module.css";
import { StudioHeader } from "./StudioHeader";

export function RenderFilm({ work, timeline, close }: { work: Project; timeline: Timeline; close: () => void }) {
  const store = useCutStore();
  const audioFailed = useCut((s) => s.audioFailed);
  const [name, setName] = useState(work.name);
  const [attempt, setAttempt] = useState(0);
  const [cover, setCover] = useState<"pending" | "failed" | "ready">("pending");
  const [started, setStarted] = useState(work.state === "exporting");
  const [busy, setBusy] = useState(false);
  const { start } = useExport(work.id);
  const first = timeline.shots[0];
  const toast = useToast();
  // Only the window whose request queued this render starts the download.
  // A reused export is downloaded immediately by useExport instead.
  const queued = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!queued.current || work.state === "exporting") return;
    const name = queued.current;
    queued.current = undefined;
    if (work.state === "exported" && work.film?.exportedAt) downloadTold(toast, work.id, work.film.size, name);
  }, [work, toast]);
  const done = started && work.state === "exported" && !busy;
  const rendering = work.state === "exporting" || busy;
  const file = name
    .trim()
    .replace(/\.mp4$/i, "")
    .replace(/[\\/:*?"<>|]/g, "_");
  const submit = async () => {
    if (!file || audioFailed || rendering || store.get().busy) return;
    setBusy(true);
    store.set({ downloadName: file });
    try {
      setStarted(
        await start({
          baseRevision: timeline.revision,
          onQueued: () => {
            queued.current = file;
          },
          onConflict: close,
        }),
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className={s.scene}>
      <StudioHeader name={work.name} back={close} disabled={rendering}>
        {t.exportSettings}
      </StudioHeader>
      <div className={s.export}>
        <div>
          <figure>
            <img
              key={attempt}
              data-portrait={work.settings.aspect === "9:16"}
              src={frameURL(work.id, first.assetId, first.from)}
              alt=""
              style={{
                aspectRatio: work.settings.aspect.replace(":", "/"),
                visibility: cover === "ready" ? "visible" : "hidden",
              }}
              onLoad={() => setCover("ready")}
              onError={() => setCover("failed")}
            />
            <figcaption>
              <span>{work.name}</span>
              <span>
                {filmClock(timeline.duration)}　·　{work.settings.aspect}
              </span>
            </figcaption>
          </figure>
          {cover === "failed" && (
            <p>
              {t.coverFailed}{" "}
              <button
                type="button"
                onClick={() => {
                  setCover("pending");
                  setAttempt(attempt + 1);
                }}
              >
                {m.retry}
              </button>
            </p>
          )}
        </div>
        <div>
          {!rendering && !done && cover === "ready" && (
            <div className={s.ready}>
              <Clapperboard size={16} />
              {t.exportReady}
            </div>
          )}
          {done && <CircleCheck className={s.ready} />}
          <h1 role="status">{done ? t.exportDone : rendering ? t.exportWait : t.exportSettings}</h1>
          {rendering && <progress aria-label={m.exportProgress} max={100} value={work.exportProgress?.percent} />}
          {done || rendering ? (
            <p>{file}.mp4</p>
          ) : (
            <label>
              {t.name}
              <input value={name} maxLength={100} onChange={(e) => setName(e.target.value)} />
            </label>
          )}
          {done && (
            <p>
              {t.total} {filmClock(timeline.duration)} · {m.shotCount(timeline.shots.length)}
            </p>
          )}
          <p className={s.location}>
            {t.location}
            <span>{t.local}</span>
          </p>
          {!rendering && !done && work.exportFailure && <p role="alert">{exportFailureText(work.exportFailure)}</p>}
          {audioFailed && !rendering && !done && <p role="alert">{t.audio}</p>}
          {!rendering && (
            <div className={s.actions}>
              {!done && (
                <button
                  className={s.primary}
                  type="button"
                  onClick={() => void submit()}
                  disabled={!file || audioFailed || cover !== "ready"}
                >
                  <Download size={16} />
                  {work.exportFailure ? m.retry : t.startExport}
                </button>
              )}
              <button type="button" onClick={close}>
                {t.back}
              </button>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
