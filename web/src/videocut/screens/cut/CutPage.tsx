import { ChevronLeft, ChevronRight, Film as FilmIcon, PanelRight, Sparkle } from "lucide-react";
import { Tabs } from "radix-ui";
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";

import type { Project } from "../../api/client";
import { CutProvider, createCutStore, type InspectorTab, select, useCut, useCutStore } from "../../app/cutStore";
import { useEditor } from "../../app/editor";
import { useAssistantLeave, useKeepAssistantWarm, useRefresh, useTimeline } from "../../app/features";
import { useNav } from "../../app/nav";
import { useOffline } from "../../app/network";
import { useFollowSelection, usePlayer } from "../../app/player";
import { useShortcuts } from "../../app/shortcuts";
import { useTracking } from "../../app/track";
import { useExportFailure } from "../../app/workAnnouncements";
import { type CutMode, cutModeOf, isMaking, statusOf } from "../../lib/pages";
import { clock, knownLength } from "../../lib/time";
import { ExitFullScreen } from "../../ui/ExitFullScreen";
import { ActionLock } from "../../ui/lock";
import { messages } from "../../ui/messages";
import { useToast } from "../../ui/Toast";
import venus from "../../ui/venus.module.css";
import styles from "../layout.module.css";
import { Assistant } from "./Assistant";
import cut from "./cut.module.css";
import { ExportButtons, ExportingLine, FeedbackButton } from "./Export";
import { Making, MakingFailed } from "./Making";
import { PartOverview } from "./PartOverview";
import { MakingStage, Player } from "./Player";
import { SettingsReadOnly } from "./SettingsReadOnly";
import { ShotTrack, ShotTrackPlaceholder } from "./ShotTrack";
import { ThisShot } from "./ThisShot";
import { UndoButton } from "./UndoButton";

// The film page (M5–M9): top bar, player, inspector and tracks. The layout,
// the shared state, the 生成中 tracks and the folding inspector are the
// skeleton's; each feature replaces its slot.
export function CutPage({ work }: { work: Project }) {
  const [store] = useState(() => createCutStore({ mode: cutModeOf(work.state), sample: work.sample }));
  // The page's mode is the project's state, and only the shell writes it.
  useEffect(() => store.set({ mode: cutModeOf(work.state) }), [store, work.state]);
  return (
    <CutProvider store={store}>
      <Film work={work} />
    </CutProvider>
  );
}

function Film({ work }: { work: Project }) {
  const nav = useNav();
  const store = useCutStore();
  const mode = useCut((state) => state.mode);
  const editor = useEditor(work.id);
  const length = useTimeline(work.id, !isMaking(mode)).data?.duration;
  useFollowSelection(work.id);
  const player = usePlayer(work.id);
  useExportFailure(work);
  // The page's events (PRD 3.6): entering, leaving, the time it shows, exports.
  useTracking(work);
  // The assistant's conversation of this opening goes with the page (决策 9).
  useAssistantLeave(work.id);
  // The assistant's model kept running while the made film is shown.
  useKeepAssistantWarm(work.id, !isMaking(mode));
  const offline = useOffline(work.id);
  const { refresh } = useRefresh(work.id);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const status = statusOf(mode);
  const label = status && messages.status[status];
  // An export takes the selection away (the prototype's startExport): the
  // inspector shows 助手 while the film exports.
  useEffect(() => {
    if (mode === "exporting") store.set(select(null));
  }, [store, mode]);

  // Ctrl+Z (⌘Z) undoes, Ctrl+Shift+Z and Ctrl+Y redo, saying so when there
  // is nothing to (M6-5); the space bar plays and pauses, and Esc takes the
  // selection away, as a press on the shot track's blank does (app/shortcuts.ts).
  // While the film is being made, or failed, there is no player and no
  // shot track, and nothing to undo: the keys are left to the page.
  const page = useRef<HTMLDivElement>(null);
  const made = !isMaking(mode);
  useShortcuts(page, {
    undo: made ? editor.undoByKey : undefined,
    redo: made ? editor.redoByKey : undefined,
    playPause: made ? player.toggle : undefined,
    deselect: made
      ? () => {
          const { mode: now, busy } = store.get();
          if (now !== "exporting" && !busy) store.set(select(null));
        }
      : undefined,
  });

  // The top bar keeps its place while the film exports (M9-2: no banner).
  // What comes and goes is left of the spacer's right end, so it takes the
  // spacer's room and moves nothing: the status label after undo (生成中,
  // 生成失败; 导出中 is the button's alone), 退出全屏 while the window fills
  // the screen, the 导出中 line (M9-2), and
  // 下载 left of 导出 (M9-1; 导出's minimum width keeps 导出 and 导出中 the
  // same). The prototype's order: 小字 · 反馈 · 下载 · 导出 (screens/cut/Export.tsx).
  // The film's length follows its name once it is made, 1024 wide and more
  // (M6-6). The 2 px line under the bar is drawn over its border, and the
  // line saying the network is down hangs under the bar, over the page, so
  // it moves nothing either.
  return (
    <ActionLock.Provider value={editor.locked}>
      <div className={styles.cut} ref={page} data-exporting={mode === "exporting"}>
        <header className={styles.topBar}>
          <button
            type="button"
            className={venus.iconButton}
            title={messages.back}
            aria-label={messages.back}
            onClick={nav.toStart}
          >
            <ChevronLeft size={16} strokeWidth={1.5} aria-hidden="true" />
          </button>
          <h1>{work.name}</h1>
          {made && length !== undefined && (
            <span className={`${styles.filmLength} ${styles.wideOnly}`}>{messages.topBarLength(clock(length))}</span>
          )}
          <UndoButton workId={work.id} />
          {label && <span className={styles.status}>{label}</span>}
          <span className={styles.spacer} />
          <ExitFullScreen />
          <ExportingLine work={work} />
          <FeedbackButton work={work} />
          <ExportButtons work={work} />
          {mode === "exporting" && <ExportLine percent={work.exportProgress?.percent ?? 0} />}
          {made && offline && <OfflineLine refresh={refresh} />}
        </header>
        <div className={styles.cutMain}>
          <div className={styles.center}>
            <Center mode={mode} work={work} />
          </div>
          <div className={styles.rail}>
            <Rail mode={mode} open={inspectorOpen} setOpen={setInspectorOpen} />
          </div>
          <aside className={styles.inspector} data-open={inspectorOpen} aria-label={messages.inspector}>
            <Inspector mode={mode} work={work} close={() => setInspectorOpen(false)} />
          </aside>
        </div>
        <Tracks mode={mode} workId={work.id} />
      </div>
    </ActionLock.Provider>
  );
}

// ExportLine is the 2 px line under the top bar while the film exports,
// drawn to the export's percent (exportProgress); 0 while it waits its turn.
function ExportLine({ percent }: { percent: number }) {
  return (
    <div
      className={styles.exportLine}
      role="progressbar"
      aria-label={messages.exportProgress}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent}
    >
      <span style={{ width: `${percent}%` }} />
    </div>
  );
}

// OfflineLine says the network is down, under the top bar, once for the
// page (PRD A.2 网络中断, made film): the preview does not say each shot
// failed meanwhile (app/player.ts). Its 重试 is the top bar's 刷新 (useRefresh).
function OfflineLine({ refresh }: { refresh: () => void }) {
  return (
    <div className={styles.offline} role="status">
      <span>{messages.offline}</span>
      <button type="button" className={styles.offlineRetry} onClick={refresh}>
        {messages.retry}
      </button>
    </div>
  );
}

function Center({ mode, work }: { mode: CutMode; work: Project }) {
  if (isMaking(mode))
    return (
      <MakingStage aspect={work.settings.aspect} length={knownLength(work.settings.filmDuration)}>
        {mode === "generating" ? <Making work={work} /> : <MakingFailed work={work} />}
      </MakingStage>
    );
  return <Player workId={work.id} aspect={work.settings.aspect} />;
}

// shownTab is the tab the inspector shows: 分镜 only while a shot is selected.
const shownTab = (tab: InspectorTab, selected: number | null): InspectorTab =>
  tab === "shot" && selected !== null ? "shot" : "assistant";

// The inspector (M8-1): the settings, read only, while the film is being
// made; once it is made, two tabs, 助手 and 分镜. A shot card turns it to 分镜
// (select); 助手 keeps the selection. 1200 wide and more, 分镜 is greyed and
// cannot be clicked until a shot is selected (aria-disabled greys it).
// Narrower, the rail's icons are the tabs, and the head has the tab's name
// and 收起 instead (CSS picks). While the film exports the inspector is grey
// and its tabs cannot be clicked (M9-2): what it shows stays, read only.
function Inspector({ mode, work, close }: { mode: CutMode; work: Project; close: () => void }) {
  const { id: workId, tag } = work;
  const store = useCutStore();
  const selected = useCut((state) => state.selectedSlot);
  const shown = useCut((state) => shownTab(state.inspectorTab, state.selectedSlot));
  // When the selection goes (a ×, Esc, an export) and takes the focused
  // button with it, the focus goes to 助手's box, or its panel while the box
  // is shut, not to the page's top: 助手 is what the inspector shows then, at
  // every width (under 1200 the tabs are the rail's icons). Only when the
  // focus was in the inspector: a click on the track's blank leaves it.
  const assistantPanel = useRef<HTMLDivElement>(null);
  const focusInside = useRef(false);
  const lastSelected = useRef(selected);
  useLayoutEffect(() => {
    const was = lastSelected.current;
    lastSelected.current = selected;
    if (was === null || selected !== null) return;
    if (!focusInside.current || document.activeElement !== document.body) return;
    // After radix shows 助手's panel, in a render of its own after this one.
    queueMicrotask(() => {
      if (document.activeElement !== document.body) return;
      const panel = assistantPanel.current;
      (panel?.querySelector<HTMLElement>("input:enabled") ?? panel)?.focus();
    });
  }, [selected]);
  // While the film is made: the settings (M5-2). Under 1200 wide the head
  // has a title and 收起, as once it is made (PRD M6-6; the user's decision
  // of 12-04); wider, no head (CSS picks).
  if (isMaking(mode)) {
    return (
      <div className={styles.inspectorBody} data-making>
        <div className={styles.inspectorHead}>
          <span className={styles.inspectorTitle}>{messages.makingInspector}</span>
          <CollapseButton close={close} />
        </div>
        <SettingsReadOnly work={work} />
      </div>
    );
  }
  // radix Tabs gives the tablist its arrow keys and one tab stop; a
  // disabled tab is skipped. The panel not shown stays in the DOM, hidden.
  // radix moves the tab stop only when a tab takes focus; a shot card turns
  // the tabs without, so the stop follows the shown tab here instead
  // (Shift+Tab would land on 助手 and, focused, turn back to it).
  const tab = (name: InspectorTab, text: string, icon?: ReactNode) => (
    <Tabs.Trigger
      value={name}
      tabIndex={shown === name ? 0 : -1}
      className={styles.tab}
      aria-disabled={name === "shot" && selected === null}
      disabled={mode === "exporting" || (name === "shot" && selected === null)}
    >
      {icon}
      {text}
    </Tabs.Trigger>
  );
  return (
    <Tabs.Root
      value={shown}
      onValueChange={(value) => store.set({ inspectorTab: value as InspectorTab })}
      className={styles.inspectorBody}
      onFocus={() => {
        focusInside.current = true;
      }}
      onBlur={(event) => {
        focusInside.current = event.currentTarget.contains(event.relatedTarget);
      }}
    >
      <div className={styles.inspectorHead}>
        <Tabs.List aria-label={messages.inspector} className={styles.tabs}>
          {tab("assistant", messages.assistant, <Sparkle size={16} strokeWidth={1.5} aria-hidden="true" />)}
          {tab("shot", messages.thisShot)}
        </Tabs.List>
        <span className={styles.inspectorTitle}>{shown === "shot" ? messages.thisShot : messages.assistant}</span>
        <Processing />
        <CollapseButton close={close} />
      </div>
      <Tabs.Content ref={assistantPanel} value="assistant" className={`${styles.inspectorPanel} ${cut.tabPanel}`}>
        <Assistant workId={workId} tag={tag} />
      </Tabs.Content>
      <Tabs.Content value="shot" className={`${styles.inspectorPanel} ${cut.tabPanel}`}>
        {selected !== null && <ThisShot workId={workId} slot={selected} />}
      </Tabs.Content>
    </Tabs.Root>
  );
}

// CollapseButton is 收起 in the folded inspector's head: a 24 px ghost
// chevron, as the prototype's, named by its tooltip.
function CollapseButton({ close }: { close: () => void }) {
  return (
    <button
      type="button"
      className={`${venus.iconButton} ${venus.small} ${styles.collapse}`}
      title={messages.collapse}
      aria-label={messages.collapse}
      onClick={close}
    >
      <ChevronRight size={16} strokeWidth={1.5} aria-hidden="true" />
    </button>
  );
}

// PROCESSING_AFTER is how long an edit runs before the inspector's head says 处理中 (M7).
const PROCESSING_AFTER = 1_000;

function Processing() {
  const busy = useCut((state) => state.busy);
  const [late, setLate] = useState(false);
  useEffect(() => {
    if (!busy) return;
    const timer = setTimeout(() => setLate(true), PROCESSING_AFTER);
    return () => {
      clearTimeout(timer);
      setLate(false);
    };
  }, [busy]);
  return busy && late ? <span className={styles.processing}>{messages.processing}</span> : null;
}

// Rail is the inspector folded under 1200 wide (M6-6): while the film is made,
// one button opens the settings; once it is made, the two tabs as icons. One
// opens its tab over the player; pressed again it stays open, and only the
// panel's 收起 closes it (the prototype's railOpen and toggleInsp; while the
// film is made too, the user's decision of 12-04). 分镜 with no shot
// selected is greyed, and a click says to select one first. A shot card
// opens the panel on 分镜, as the prototype's selectClip does; at 1200 wide
// and more the open state shows nothing. While the film exports both icons
// are greyed and cannot be clicked (M9-2).
function Rail({ mode, open, setOpen }: { mode: CutMode; open: boolean; setOpen: (open: boolean) => void }) {
  const store = useCutStore();
  const toast = useToast();
  const selected = useCut((state) => state.selectedSlot);
  const shown = useCut((state) => shownTab(state.inspectorTab, state.selectedSlot));
  const exporting = mode === "exporting";
  useEffect(() => {
    if (selected !== null) setOpen(true);
  }, [selected, setOpen]);
  if (isMaking(mode)) {
    return (
      <button
        type="button"
        className={styles.back}
        title={messages.inspector}
        aria-expanded={open}
        onClick={() => setOpen(true)}
      >
        <PanelRight size={18} />
      </button>
    );
  }
  const turnTo = (tab: InspectorTab) => {
    store.set({ inspectorTab: tab });
    setOpen(true);
  };
  return (
    <>
      <button
        type="button"
        className={styles.railIcon}
        title={messages.assistant}
        aria-label={messages.assistant}
        aria-pressed={open && shown === "assistant"}
        disabled={exporting}
        onClick={() => turnTo("assistant")}
      >
        <Sparkle size={16} strokeWidth={1.5} />
      </button>
      <button
        type="button"
        className={styles.railIcon}
        title={messages.thisShot}
        aria-label={messages.thisShot}
        aria-pressed={open && shown === "shot"}
        aria-disabled={selected === null}
        disabled={exporting}
        onClick={() => (selected === null ? toast(messages.pickShotFirst) : turnTo("shot"))}
      >
        <FilmIcon size={16} strokeWidth={1.5} />
      </button>
    </>
  );
}

// The tracks: parts and shots. While the film is being made the parts are
// drawn from the song, and the shots say they come once it is made (M5-1).
function Tracks({ mode, workId }: { mode: CutMode; workId: string }) {
  const making = isMaking(mode);
  return (
    <div className={styles.tracks}>
      <PartOverview workId={workId} making={making} />
      {making ? (
        // The shot track as high as once the film is made, 生成完成后出现
        // where the cards go (the prototype's .is-wait .empty-hint).
        <ShotTrackPlaceholder making={workId} />
      ) : (
        <ShotTrack workId={workId} />
      )}
    </div>
  );
}
