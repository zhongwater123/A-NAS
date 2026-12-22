import { Upload } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import type { Project, Timeline } from "../../api/client";
import { CutProvider, createCutStore, useCut, useCutStore } from "../../app/cutStore";
import { useEditor } from "../../app/editor";
import { useAssistantLeave, useKeepAssistantWarm, useTimeline } from "../../app/features";
import { useNav } from "../../app/nav";
import { shotAt, usePlayer, usePlayerView } from "../../app/player";
import { useShortcuts } from "../../app/shortcuts";
import { useTracking } from "../../app/track";
import { cutModeOf, isMaking } from "../../lib/pages";
import { ActionLock } from "../../ui/lock";
import { messages as m } from "../../ui/messages";
import { filmText as t } from "../../ui/messages/refine";
import { useToast } from "../../ui/Toast";
import { Adjust } from "./Adjust";
import { Composition } from "./Composition";
import { Generation } from "./Generation";
import { RenderFilm } from "./RenderFilm";
import s from "./refine.module.css";
import { StudioHeader } from "./StudioHeader";
import { useTrackDrag } from "./useTrackDrag";
import { Viewer } from "./Viewer";

type Props = { work: Project };
export function CutPage({ work }: Props) {
  const [store] = useState(() => createCutStore({ mode: cutModeOf(work.state), sample: work.sample }));
  useLayoutEffect(() => store.set({ mode: cutModeOf(work.state) }), [store, work.state]);
  return (
    <CutProvider store={store}>
      <Film work={work} />
    </CutProvider>
  );
}
function Film({ work }: Props) {
  const generating = isMaking(cutModeOf(work.state));
  const timeline = useTimeline(work.id, !generating);
  useTracking(work);
  useAssistantLeave(work.id);
  useKeepAssistantWarm(work.id, !generating);
  const [waiting, setWaiting] = useState(generating);
  const player = usePlayerView();
  const { retryPicture } = usePlayer(work.id);
  const toast = useToast();
  const wasWaiting = useRef(waiting);
  useEffect(() => {
    if (wasWaiting.current && !waiting) toast(m.generated);
    wasWaiting.current = waiting;
  }, [waiting, toast]);
  if (generating && !waiting) setWaiting(true);
  if (waiting && !generating && player.picture && !player.failed) setWaiting(false);
  const nav = useNav();
  if (generating) return <Generation work={work} />;
  const data = timeline.data;
  if (!data?.shots.length || !(data.duration > 0) || !Number.isFinite(data.duration)) {
    if (timeline.isPending) return <Generation work={work} opening />;
    return (
      <section className={s.center}>
        <button type="button" onClick={nav.toStart}>
          {m.back}
        </button>
        <button type="button" onClick={() => void timeline.refetch()}>
          {t.reload}
        </button>
      </section>
    );
  }
  return (
    <>
      {waiting && <Generation work={work} opening retryPicture={player.failed ? retryPicture : undefined} />}
      <div className={s.film} hidden={waiting}>
        <Studio work={work} timeline={data} waiting={waiting} />
      </div>
    </>
  );
}
function Studio({ work, timeline, waiting }: Props & { timeline: Timeline; waiting: boolean }) {
  const store = useCutStore();
  const toast = useToast();
  const nav = useNav();
  const editor = useEditor(work.id);
  const player = usePlayer(work.id);
  const page = useRef<HTMLDivElement>(null);
  const [exportOpen, setExportOpen] = useState(work.state === "exporting");
  const exporting = exportOpen || work.state === "exporting";
  const current = useCut((state) => shotAt(timeline.shots, state.playhead)) ?? timeline.shots[0];
  const drag = useTrackDrag(work.id, timeline, current.slot);
  const trial = useCut((state) => state.trial);
  const audioFailed = useCut((state) => state.audioFailed);
  const toggle = useRef<() => void>(() => {});
  useLayoutEffect(() => {
    store.set({ selectedSlot: current.slot, trial: undefined, trialPosition: undefined });
  }, [store, current.slot, timeline.revision]);
  useShortcuts(
    page,
    exporting || waiting
      ? {}
      : {
          playPause: () => toggle.current(),
          undo: editor.undoByKey,
          redo: editor.redoByKey,
          deselect: () => store.set({ trial: undefined }),
        },
  );
  const open = () => {
    player.pause();
    if (trial) {
      store.set({ trial: { ...trial, autoplay: false }, trialPosition: trial.from });
      toast(t.unapplied);
      return;
    }
    if (audioFailed) {
      toast(t.audio);
      return;
    }
    setExportOpen(true);
  };
  return (
    <ActionLock.Provider value={editor.locked}>
      <div ref={page} className={s.studio} hidden={exporting}>
        <StudioHeader stage={3} back={nav.toStart}>
          <button type="button" className={s.primary} disabled={editor.busy} onClick={open}>
            <Upload size={16} />
            {m.export}
          </button>
        </StudioHeader>
        <Viewer work={work} timeline={timeline} current={current} toggleRef={toggle} />
        <Adjust key={current.slot} workId={work.id} shot={current} timeline={timeline} drag={drag} />
        <Composition workId={work.id} timeline={timeline} current={current} drag={drag} />
        {drag.overlay}
      </div>
      {exporting && <RenderFilm work={work} timeline={timeline} close={() => setExportOpen(false)} />}
    </ActionLock.Provider>
  );
}
