// 段落总览与换序 (M6-3): the film's parts as blocks as long as they are, the
// current one outlined in orange, each with its name and length, and the
// playhead over them. A click turns the shot track to the part and puts
// the playhead at its start. A block dragged onto another and let go swaps
// the two parts' shots (useEditor's reorderParts); the target is outlined
// while the drag is over it, and a drop anywhere else does nothing. A
// candidate of the assistant held over a block for half a second turns the
// shot track to it, the selection kept (M8-2, app/drag.ts).
//
// 1023 wide and less, or under 800 high, the row gives way to PartChips in
// the shot track's tool row: the names alone, clicked but not dragged (the
// prototype's .tl-ov and .segchips, PRD M6-3). The tool row also has the
// hint 拖段落块换顺序 (DragPartsHint, the prototype's line 519). While the
// film is made the blocks cannot be clicked, each outlined with its length
// (PRD A.2 生成中态).
import { type CSSProperties, type DragEvent, useRef, useState } from "react";

import type { Shot, Timeline } from "../../api/client";
import { select, useCut, useCutStore } from "../../app/cutStore";
import { useTurnWhileDragging } from "../../app/drag";
import { useEditor } from "../../app/editor";
import { useSongStructure, useTimeline } from "../../app/features";
import { partName } from "../../app/parts";
import { clock } from "../../lib/time";
import { messages } from "../../ui/messages";
import { useToast } from "../../ui/Toast";
import styles from "./parts.module.css";

// A part dragged carries its index under this type, so a drop knows it from
// a candidate (app/drag.ts) or a file.
const PART = "application/x-venus-part";

type Part = Timeline["parts"][number];

/**
 * anchorsLeftOut is how many changed shots (anchors) a swap of parts from
 * and to cannot keep: each part's shots are poured into the other's slots,
 * and where there are fewer slots shots go from the end, anchors last
 * (PRD 3.1, M6-3), so only anchors beyond the slots are left out.
 */
export function anchorsLeftOut(parts: readonly Part[], shots: readonly Shot[], from: number, to: number): number {
  const slotsOf = (index: number) => parts.find((p) => p.index === index)?.slots.length ?? 0;
  const anchorsOf = (index: number) => shots.filter((s) => s.part === index && s.anchor).length;
  return Math.max(0, anchorsOf(from) - slotsOf(to)) + Math.max(0, anchorsOf(to) - slotsOf(from));
}

export function PartOverview({ workId, making }: { workId: string; making: boolean }) {
  const store = useCutStore();
  const toast = useToast();
  const editor = useEditor(workId);
  const exporting = useCut((state) => state.mode === "exporting");
  const busy = useCut((state) => state.busy);
  const activePart = useCut((state) => state.activePart);
  const song = useSongStructure(workId, making);
  const timeline = useTimeline(workId, false).data;
  const turnWhileDragging = useTurnWhileDragging();
  // The part being dragged, and the one the drag is over.
  const [dragged, setDragged] = useState<number | null>(null);
  const [over, setOver] = useState<number | null>(null);
  const draggedRef = useRef<number | null>(null);
  const parts = (making ? song.data?.parts : timeline?.parts) ?? [];
  const length = (making ? undefined : timeline?.duration) ?? parts.at(-1)?.end ?? 0;
  // A part is clicked to turn to it: not while the film is made, exports or
  // an edit is made (PRD A.5). It is dragged only where the film may change.
  const clickable = !making && !exporting && !busy;
  const movable = clickable && !editor.locked;

  const turnTo = (part: Part) => store.set({ activePart: part.index, playhead: part.start });

  const endDrag = () => {
    draggedRef.current = null;
    setDragged(null);
    setOver(null);
  };

  const swap = async (from: number, to: number) => {
    if (!timeline) return;
    const leftOut = anchorsLeftOut(timeline.parts, timeline.shots, from, to);
    const target = timeline.parts.find((p) => p.index === to);
    if (!(await editor.reorderParts(from, to))) return;
    // As the prototype's reorder: the shot track shows the part dragged onto,
    // the selection goes and the inspector shows 助手.
    store.set({ ...select(null), ...(target && { activePart: target.index, playhead: target.start }) });
    if (leftOut > 0) toast(messages.anchorsLeftOut(leftOut));
  };

  const dragHandlers = (part: Part) => {
    const turn = turnWhileDragging(() => store.set({ activePart: part.index, playhead: part.start }));
    const carriesPart = (event: DragEvent) => Array.from(event.dataTransfer.types).includes(PART);
    return {
      draggable: movable,
      onDragStart: (event: DragEvent<HTMLButtonElement>) => {
        if (!movable) {
          event.preventDefault();
          return;
        }
        event.dataTransfer.setData(PART, String(part.index));
        event.dataTransfer.effectAllowed = "move";
        draggedRef.current = part.index;
        setDragged(part.index);
      },
      onDragEnd: endDrag,
      onDragEnter: (event: DragEvent) => {
        turn.onDragEnter(event);
        if (carriesPart(event) && draggedRef.current !== part.index) setOver(part.index);
      },
      onDragOver: (event: DragEvent) => {
        if (!carriesPart(event) || draggedRef.current === part.index) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        setOver(part.index);
      },
      onDragLeave: (event: DragEvent) => {
        turn.onDragLeave(event);
        setOver((now) => (now === part.index ? null : now));
      },
      onDrop: (event: DragEvent) => {
        turn.onDrop();
        const from = Number(event.dataTransfer.getData(PART) || draggedRef.current);
        endDrag();
        if (!from || from === part.index || !movable) return;
        event.preventDefault();
        void swap(from, part.index);
      },
    };
  };

  return (
    <section className={styles.overview} aria-label={messages.parts} data-making={making}>
      <span className={styles.label} aria-hidden>
        {messages.parts}
      </span>
      <div className={styles.blocks}>
        {parts.map((part) => (
          <button
            key={part.index}
            type="button"
            className={styles.part}
            style={{ "--part-length": part.end - part.start } as CSSProperties}
            aria-label={partName(part, parts)}
            aria-current={!making && part.index === activePart}
            data-dragged={dragged === part.index}
            data-over={over === part.index}
            disabled={!clickable}
            onClick={() => turnTo(part)}
            {...dragHandlers(part)}
          >
            <span className={styles.name}>{partName(part, parts)}</span>
            <span className={styles.length}>{clock(part.end - part.start)}</span>
          </button>
        ))}
        {!making && <Playhead length={length} />}
      </div>
    </section>
  );
}

/**
 * PartChips is the parts in the shot track's tool row 1023 wide and less, or
 * under 800 high, where the blocks' row gives way (the prototype's
 * .segchips): 段落 and the names, the current one marked; a click turns the
 * shot track, as a block's does. They cannot be dragged (PRD M6-3). Wider
 * and higher the stylesheet hides them.
 */
export function PartChips({ workId }: { workId: string }) {
  const store = useCutStore();
  const parts = useTimeline(workId, false).data?.parts ?? [];
  const activePart = useCut((state) => state.activePart);
  const locked = useCut((state) => state.busy || state.mode === "exporting");
  return (
    <span className={styles.chips} data-parts>
      <span className={styles.chipsLabel}>{messages.parts}</span>
      {parts.map((part) => (
        <button
          key={part.index}
          type="button"
          className={styles.chip}
          aria-current={part.index === activePart}
          disabled={locked}
          onClick={() => store.set({ activePart: part.index, playhead: part.start })}
        >
          {partName(part, parts)}
        </button>
      ))}
    </span>
  );
}

/**
 * The tool row's hint, on its right (the prototype's line 519): at every
 * width once the film is made, as the prototype; not for the sample, whose
 * parts are never dragged.
 */
export function DragPartsHint() {
  const sample = useCut((state) => state.sample);
  if (sample) return null;
  return (
    <span className={styles.hint} data-parts>
      {messages.dragPartsHint}
    </span>
  );
}

function Playhead({ length }: { length: number }) {
  const left = useCut((state) => `${length > 0 ? (Math.min(state.playhead, length) / length) * 100 : 0}%`);
  return <span className={styles.playhead} style={{ left }} data-playhead aria-hidden />;
}
