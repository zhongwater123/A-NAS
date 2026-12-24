// The film page's ViewModel (docs/specs/videocut-web-layers.md, step 6):
// one object of the page's state and commands, grouped by what they are
// for, made once by <CutScreen> and read by any component of the page with
// useCutScreen(). What changes many times a second (the playhead) or takes a
// component's own argument (a slot's candidates) is not in it: those are
// the reading hooks index.ts gives beside it, which the component that
// shows them subscribes to itself.
import { createContext, type ReactNode, useContext } from "react";

import type { Project } from "../../api/client";
import { isMaking } from "../../lib/pages";
import { workTold } from "../../model/told";
import { useFeedback } from "../shell/feedback";
import { useGenerate } from "../shell/making";
import { useOffline } from "../shell/network";
import { useUploadingHere } from "../shell/uploads";
import { useAssistant, useAssistantLeave, useKeepAssistantWarm } from "./assistant";
import { CutProvider, type CutStore, useCut, useCutStore } from "./cutStore";
import { useEditor } from "./editor";
import { useExport, useExportFailure } from "./export";
import { useFollowSelection, usePlayer } from "./player";
import { useRefresh } from "./refresh";
import { useTracking } from "./track";

const { tell } = workTold;

function useViewModel(workId: string) {
  const store = useCutStore();
  const editor = useEditor(workId);
  const player = usePlayer(workId);
  const assistant = useAssistant(workId);
  const exporting = useExport(workId);
  const { refresh } = useRefresh(workId);
  const offline = useOffline(workId);
  const feedback = useFeedback();
  const { retry, prepare, starting } = useGenerate(workId);
  const uploadingHere = useUploadingHere(workId);
  return {
    workId,
    /** The page's state: read in a handler with get, changed with set; shown with useCut. */
    store,
    /** The edits to the film, undo and redo, and whether they are held back (useEditor). */
    editor,
    /** Play, pause, a shot's start, a picture tried again; whether it plays is usePlayerView's. */
    player,
    /** A sentence to the assistant, and a reply's 赞 or 踩. */
    assistant,
    /** 导出, under the page's lock. */
    exporting,
    /** 刷新: the whole work read again. */
    refresh,
    /** Whether the network is down (the top bar says so once). */
    offline,
    /** The desktop's 问题反馈, with the work filled in. */
    feedback,
    /** While the film is made or failed: 重试, 返回准备, whether this tab uploads, and what was told. */
    making: { retry, prepare, starting, uploadingHere, tell },
  };
}

export type CutViewModel = ReturnType<typeof useViewModel>;

const Screen = createContext<CutViewModel | null>(null);

function Bind({ workId, children }: { workId: string; children: ReactNode }) {
  return <Screen value={useViewModel(workId)}>{children}</Screen>;
}

/**
 * The film page's ViewModel, mounted once by the page with the page's
 * state (store), or by a test that renders a part of the page alone.
 */
export function CutScreen({ workId, store, children }: { workId: string; store?: CutStore; children: ReactNode }) {
  return (
    <CutProvider store={store}>
      <Bind workId={workId}>{children}</Bind>
    </CutProvider>
  );
}

/** The film page's state and commands, for any component of the page. */
export function useCutScreen(): CutViewModel {
  const model = useContext(Screen);
  if (!model) throw new Error("useCutScreen needs <CutScreen>");
  return model;
}

/**
 * What the film page does once while it shows, mounted by the page alone
 * (not by <CutScreen>, so that a test of one part does none of it): the
 * playhead follows a new selection, a failed export is told, the page's
 * events are kept, the assistant's conversation goes with the page (决策 9),
 * and its model is kept running while the made film shows.
 */
export function useCutPage(work: Project) {
  useFollowSelection(work.id);
  useExportFailure(work);
  useStudioPage(work);
}

/**
 * The same without the playhead following the selection, which the 精修 page
 * takes from the playhead, nor a failed export told: RenderFilm shows it.
 */
export function useStudioPage(work: Project) {
  const mode = useCut((state) => state.mode);
  useTracking(work);
  useAssistantLeave(work.id);
  useKeepAssistantWarm(work.id, !isMaking(mode));
}
