// 镜头轨 (M6-2): the shot cards of the part showing, as wide as their slots
// are long and no narrower than 48 px, and a band over them for the beats.
// One orange playhead runs down the two in the column it is in, so they
// meet at the same moment whatever the cards' widths or the row's scroll
// (#846 C5, the user's choice A of 12-06); the member drags it. The music
// of the part is no longer drawn over them (the meeting of 12-08): the
// tool row names the part by its section, and under it the planning's
// sentence on what the part shows (VideoCutPart.summary). A click on a
// card selects it (the player follows the selection to its start); the
// card again, or the blank between, takes the selection away. While the
// film plays into another part, the player turns the track to it
// (app/player.ts), and the current shot's card is kept in sight
// (useFollowPlaying). 1023 wide and less, the tool row's part name, times
// and count give way (the prototype). A card pressed and dragged sideways
// moves its shot to another slot of the part (useCardDrag): the cards it
// passes slide aside with a spring, and it springs into place when let go.
import type { CSSProperties, PointerEvent as ReactPointerEvent, RefObject } from "react";
import { useEffect, useRef, useState } from "react";

import type { Shot } from "../../api/client";
import { select, useCut, useCutStore } from "../../app/cutStore";
import { carriesCandidate, droppedCandidate } from "../../app/drag";
import { useEditor } from "../../app/editor";
import { useSongStructure, useTimeline } from "../../app/features";
import { useFootageHost, useLocalFootage } from "../../app/localFootage";
import { frameURL } from "../../app/media";
import { partName } from "../../app/parts";
import { shotAt } from "../../app/player";
import { trackPick } from "../../app/track";
import { clock, duration } from "../../lib/time";
import { messages } from "../../ui/messages";
import { DragPartsHint, PartChips } from "./PartOverview";
import styles from "./tracks.module.css";

// A drag stops just short of the part's end, so the playhead stays in it.
const SHORT_OF_END = 0.001;

// seconds are the film's whole seconds from start up to end, the first left
// out when it is the shot's start: the shot before labels it.
const seconds = (start: number, end: number): number[] => {
  const out: number[] = [];
  for (let second = Math.ceil(start + 0.05); second < end - 0.05; second++) out.push(second);
  return out;
};

// fractionIn is how far into shot the playhead is (0–1), or null when it is
// in another shot; the film's end is the last shot's.
const fractionIn = (shot: Shot, t: number, last: boolean): number | null =>
  t >= shot.start && (t < shot.end || (last && t <= shot.end)) ? (t - shot.start) / (shot.end - shot.start) : null;

// The ticks on the band are the song's beats, in seconds into the film
// (VideoCutSongStructure.beats); while the song's structure has none, the
// band is drawn without them.
export function ShotTrack({ workId }: { workId: string }) {
  const store = useCutStore();
  const timelineQuery = useTimeline(workId, false);
  const timeline = timelineQuery.data;
  const song = useSongStructure(workId).data;
  const beats = song?.beats;
  const activePart = useCut((state) => state.activePart);
  const selected = useCut((state) => state.selectedSlot);
  // While an edit is made, the cards cannot be clicked (M7); while the film
  // exports nothing in the track can be, nor the playhead dragged (M9-2).
  // The playhead still moves as the film plays.
  const exporting = useCut((state) => state.mode === "exporting");
  const busy = useCut((state) => state.busy);
  const locked = exporting || busy;
  const editor = useEditor(workId);
  // Videos from this computer waiting for their slots (M7-4) live as long
  // as the track does: the made film's page.
  useFootageHost(workId);
  const footage = useLocalFootage();
  const row = useFollowPlaying(timeline?.shots);
  // A drag holds the shots it began on: a part turning, or the timeline read
  // again (changed in another tab), drops it, so that its release never moves
  // another shot (#963 review).
  const cardDrag = useCardDrag(row, locked, `${activePart}@${timeline?.revision}`, (slot, to) =>
    editor.moveShot(slot, to),
  );
  // The drag going on, ended when the track goes (the film made again) or the
  // film starts exporting under it: neither lets go of the pointer, and
  // dragging left true would keep the next drag from pausing the film.
  const dragEnd = useRef<(() => void) | null>(null);
  useEffect(() => () => dragEnd.current?.(), []);
  useEffect(() => {
    if (exporting) dragEnd.current?.();
  }, [exporting]);
  const part = timeline?.parts.find((p) => p.index === activePart) ?? timeline?.parts[0];
  // Held only while the timeline is on its way: failed, or with no parts,
  // there is nothing to wait for (#1100 review).
  if (!timeline || !part) return timelineQuery.isPending ? <ShotTrackPlaceholder /> : null;
  const shots = timeline.shots.filter((shot) => shot.part === part.index);
  const lastSlot = timeline.shots.at(-1)?.slot;

  // timeAt is the time in the part under a point of the row: the column the
  // point is over, or the nearest one.
  const timeAt = (x: number): number | undefined => {
    const columns = Array.from(row.current?.querySelectorAll<HTMLElement>("[data-slot]") ?? []);
    for (const [i, column] of columns.entries()) {
      const box = column.getBoundingClientRect();
      if (x >= box.right && i < columns.length - 1) continue;
      const shot = shots.find((s) => String(s.slot) === column.dataset.slot);
      if (!shot) return undefined;
      const into = box.width > 0 ? Math.min(Math.max((x - box.left) / box.width, 0), 1) : 0;
      return shot.start + into * (shot.end - shot.start);
    }
    return undefined;
  };

  // A press on the blank between the cards takes the selection away; with
  // the keys, Esc does (app/shortcuts.ts). A press on the band or the
  // playhead drags the playhead: the film pauses, and the playhead stays
  // where it is let go. The selection stays.
  const press = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (exporting) return;
    if (event.target === event.currentTarget) {
      if (!locked) store.set(select(null));
      return;
    }
    if (!(event.target instanceof Element) || !event.target.closest("[data-drag]")) return;
    event.preventDefault();
    // The player pauses when dragging starts: the blocks of the page do not call one another.
    store.set({ dragging: true });
    const to = (x: number) => {
      const t = timeAt(x);
      if (t !== undefined) store.set({ playhead: Math.min(t, part.end - SHORT_OF_END) });
    };
    to(event.clientX);
    const element = event.currentTarget;
    element.setPointerCapture(event.pointerId);
    const move = (moved: PointerEvent) => to(moved.clientX);
    const end = () => {
      dragEnd.current = null;
      store.set({ dragging: false });
      element.removeEventListener("pointermove", move);
      element.removeEventListener("pointerup", end);
      element.removeEventListener("pointercancel", end);
    };
    dragEnd.current = end;
    element.addEventListener("pointermove", move);
    element.addEventListener("pointerup", end);
    element.addEventListener("pointercancel", end);
  };

  return (
    <section className={styles.shotTrack} aria-label={messages.shotTrack} data-exporting={exporting}>
      <div className={styles.tools}>
        <span className={styles.partName}>{partName(part, timeline.parts)}</span>
        <span className={styles.range}>{`${clock(part.start)}–${clock(part.end)}`}</span>
        <span>{messages.shotCount(shots.length)}</span>
        {/* M6-3's: the parts' names where their blocks give way, and its hint (#847). */}
        <PartChips workId={workId} />
        <DragPartsHint />
      </div>
      <span className={styles.label} aria-hidden>
        {messages.shots}
      </span>
      {/* One line, kept when a part has none, so turning parts moves nothing;
          a longer sentence ends in … and shows whole on hover. */}
      <p
        className={styles.summary}
        aria-label={part.summary ? messages.partSummary : undefined}
        aria-hidden={!part.summary || undefined}
        title={part.summary || undefined}
      >
        {part.summary}
      </p>
      <div ref={row} className={styles.cards} onPointerDown={press}>
        {shots.map((shot) => (
          <div
            key={shot.slot}
            className={styles.column}
            style={{ flexGrow: shot.end - shot.start }}
            data-slot={shot.slot}
          >
            <div className={styles.band} data-drag>
              {/* The film's whole seconds, so the member can tell which second a
                    moment is (the time code under the player says it only for the playhead). */}
              {seconds(shot.start, shot.end).map((second) => (
                <span
                  key={`s${second}`}
                  className={styles.second}
                  style={{ left: `${((second - shot.start) / (shot.end - shot.start)) * 100}%` }}
                >
                  {clock(second)}
                </span>
              ))}
              {beats
                ?.filter((beat) => beat >= shot.start && beat < shot.end)
                .map((beat) => (
                  <span
                    key={beat}
                    className={styles.tick}
                    data-beat={beat}
                    style={{ left: `${((beat - shot.start) / (shot.end - shot.start)) * 100}%` }}
                  />
                ))}
            </div>
            <button
              type="button"
              className={styles.card}
              // An assistant's result dropped on the card replaces its shot
              // (M8-2), around the frame the search hit.
              onDragOver={(event) => {
                if (locked || !carriesCandidate(event.dataTransfer)) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = "copy";
              }}
              onDrop={(event) => {
                const dropped = droppedCandidate(event.dataTransfer);
                if (locked || !dropped) return;
                event.preventDefault();
                void editor
                  .replace(shot.slot, dropped.beat, dropped.at)
                  // Only a search result dropped is a result taken, of the reply that showed it.
                  .then(
                    (made) =>
                      made && dropped.reply !== undefined && trackPick(workId, dropped.reply, dropped.beat, shot.slot),
                  );
              }}
              aria-label={messages.shot(shot.slot)}
              aria-pressed={selected === shot.slot}
              disabled={locked}
              data-lifted={cardDrag.lifted === shot.slot || undefined}
              style={cardDrag.styleOf(shot.slot)}
              onPointerDown={(event) => cardDrag.press(event, shot.slot)}
              // The space bar on a card plays and pauses, as anywhere on the
              // page, and does not click it (app/shortcuts.ts; the product
              // manager's decision of 12-04).
              // A click selecting the card also puts the playhead where it
              // lands in the card, so the player shows that moment, not the
              // shot's first frame (useFollowSelection leaves a playhead
              // already in the shot; the user's ask of 12-08). One taking the
              // selection off moves nothing.
              onClick={(event) => {
                if (cardDrag.swallowClick()) return;
                const deselect = selected === shot.slot;
                const box = event.currentTarget.getBoundingClientRect();
                const into =
                  !deselect && event.detail > 0 && box.width > 0
                    ? Math.min(Math.max((event.clientX - box.left) / box.width, 0), 1)
                    : 0;
                store.set({
                  ...select(deselect ? null : shot.slot),
                  ...(into > 0
                    ? {
                        playhead: Math.min(shot.start + into * (shot.end - shot.start), part.end - SHORT_OF_END),
                        placed: true,
                      }
                    : {}),
                });
              }}
            >
              <img
                className={styles.frame}
                src={frameURL(workId, shot.assetId, shot.from)}
                alt=""
                loading="lazy"
                draggable={false}
              />
              <span className={styles.index}>{shot.slot}</span>
              <span className={styles.length}>{duration(shot.end - shot.start)}</span>
            </button>
            {/* A video from this computer on its way to the slot (M7-4): 上传中,
                then 分析中, over the shot it keeps meanwhile, and × to give up
                (the prototype's .clip .up). */}
            {footage.waiting[shot.slot] && (
              <>
                <span className={styles.waiting}>
                  {footage.waiting[shot.slot] === "uploading" ? messages.shotUploading : messages.shotAnalysing}
                </span>
                <button
                  type="button"
                  className={styles.cancelWaiting}
                  aria-label={messages.cancelUpload(shot.slot)}
                  title={messages.cancelUpload(shot.slot)}
                  onClick={() => footage.cancel(shot.slot)}
                >
                  ×
                </button>
              </>
            )}
            <Playhead shot={shot} last={shot.slot === lastSlot} />
          </div>
        ))}
      </div>
    </section>
  );
}

/**
 * ShotTrackPlaceholder holds the shot track's room until the timeline comes:
 * its tool row, the summary's line and a row of cards as high as the real
 * ones, so the player above does not shrink when they come (it fits the frame
 * to the room the tracks leave; the jump on entering a made film). While the
 * film is made (making, the work's id), the same room says the cards come once it is made,
 * and the tool row has the song's parts where the blocks give way, so the
 * player does not move when the film comes either (the prototype's
 * .is-wait .empty-hint).
 */
export function ShotTrackPlaceholder({ making }: { making?: string }) {
  return (
    <section className={styles.shotTrack} aria-label={messages.shotTrack} aria-busy={!making || undefined}>
      {/* A no-break space, a line of the row's text: a flex row drops a
          plain space, and would be 0 high in a wide window (#1100 review). */}
      <div className={styles.tools}>
        <span aria-hidden>{"\u00a0"}</span>
        {making && <PartChips workId={making} making />}
      </div>
      <span className={styles.label} aria-hidden>
        {messages.shots}
      </span>
      <p className={styles.summary} aria-hidden />
      <div className={styles.cards}>
        <div className={styles.column}>
          <div />
          {making ? (
            <p className={styles.hint}>{messages.shotsAfterGenerating}</p>
          ) : (
            <div className={styles.cardPlaceholder} />
          )}
        </div>
      </div>
    </section>
  );
}

// DRAG_START is how far a pressed card must go sideways before it is dragged:
// less is a click.
const DRAG_START = 6;
// SPRING is the cards' springy settle: it overshoots a little and comes back.
const SPRING = "transform 420ms cubic-bezier(0.34, 1.56, 0.64, 1)";

// CardDrag is a card being dragged to another slot of the part: its slot,
// how far it went, the slot it would land in, and the columns' places when
// it was picked up.
type CardDrag = {
  slot: number;
  dx: number;
  target: number;
  boxes: { slot: number; left: number; width: number }[];
  // settling: let go, the card springs to its new place while the edit is made.
  settling: boolean;
};

// landing is the slot a card dragged dx lands in: the last column whose
// middle its own middle passed.
const landing = (drag: Omit<CardDrag, "target" | "settling">): number => {
  const i = drag.boxes.findIndex((b) => b.slot === drag.slot);
  const me = drag.boxes[i];
  const middle = me.left + me.width / 2 + drag.dx;
  let target = drag.slot;
  for (const [k, box] of drag.boxes.entries()) {
    const theirs = box.left + box.width / 2;
    if ((k > i && middle > theirs) || (k < i && middle < theirs && target === drag.slot)) target = box.slot;
  }
  return target;
};

// shiftOf is how far a card moves while drag is on: the dragged one with the
// pointer (to its new place once let go), those it passed one card's room
// the other way.
const shiftOf = (drag: CardDrag, slot: number): number => {
  const i = drag.boxes.findIndex((b) => b.slot === drag.slot);
  const j = drag.boxes.findIndex((b) => b.slot === drag.target);
  const k = drag.boxes.findIndex((b) => b.slot === slot);
  const room = (from: number, to: number) => drag.boxes[to].left - drag.boxes[from].left;
  if (slot === drag.slot) {
    if (!drag.settling) return drag.dx;
    // Its left edge where the last card it passed ends, less its own width.
    return j > i ? room(i, j) + drag.boxes[j].width - drag.boxes[i].width : room(i, j);
  }
  const gap = (i + 1 < drag.boxes.length ? room(i, i + 1) : drag.boxes[i].width) - drag.boxes[i].width;
  const step = drag.boxes[i].width + gap;
  if (j > i && k > i && k <= j) return -step;
  if (j < i && k >= j && k < i) return step;
  return 0;
};

// useCardDrag lets the member drag a shot card along its part to move the
// shot (move_shot, the user's ask of 12-08). The cards between slide aside
// with a spring as it passes them; let go, it springs into its new place,
// and the timeline the edit answers takes over where the cards then stand.
// An edit refused springs it all back. A drag going on when the track goes
// (the member left the page), the track locks (the film exports), the
// track turns to another part (the film played into it) or the browser
// cancels the gesture is dropped: its listeners go and no edit is made
// (#963 review).
function useCardDrag(
  row: RefObject<HTMLDivElement | null>,
  locked: boolean,
  shots: string,
  move: (slot: number, to: number) => Promise<boolean>,
) {
  const [drag, setDrag] = useState<CardDrag | null>(null);
  const swallow = useRef(false);
  // drop ends the drag going on without moving anything; null when none is.
  const drop = useRef<(() => void) | null>(null);
  // The shots changing, the track locking, or the track going drops it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: what changes is what drops it
  useEffect(() => () => drop.current?.(), [shots, locked]);

  const press = (event: ReactPointerEvent<HTMLButtonElement>, slot: number) => {
    // A press of its own ends what the last release held back: a click the
    // release never had (the card locked meanwhile) swallows no later one.
    swallow.current = false;
    if (locked || drag || event.button !== 0) return;
    const card = event.currentTarget;
    const x0 = event.clientX;
    const pointer = event.pointerId;
    let current: CardDrag | null = null;
    function stop() {
      drop.current = null;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
    }
    function onCancel(cancelled: PointerEvent) {
      if (cancelled.pointerId === pointer) drop.current?.();
    }
    function onMove(moved: PointerEvent) {
      if (moved.pointerId !== pointer) return;
      const dx = moved.clientX - x0;
      if (!current && Math.abs(dx) < DRAG_START) return;
      let boxes = current?.boxes;
      if (!boxes) {
        boxes = Array.from(row.current?.querySelectorAll<HTMLElement>("[data-slot]") ?? []).map((column) => {
          const box = column.getBoundingClientRect();
          return { slot: Number(column.dataset.slot), left: box.left, width: box.width };
        });
        if (boxes.length < 2) return stop();
        card.setPointerCapture(pointer);
      }
      const base = { slot, dx, boxes };
      current = { ...base, target: landing(base), settling: false };
      setDrag(current);
    }
    function onUp(ended: PointerEvent) {
      if (ended.pointerId !== pointer) return;
      stop();
      if (!current) return;
      swallow.current = true;
      const released = current;
      if (released.target === released.slot) return setDrag(null);
      setDrag({ ...released, settling: true });
      void move(released.slot, released.target).then((made) => {
        // Made: the timeline now holds the shots where the cards stand, so the
        // cards drop their shifts at once; refused, they spring back.
        if (made) return setDrag(null);
        setDrag({ ...released, dx: 0, target: released.slot, settling: true });
        setTimeout(() => setDrag(null), 450);
      });
    }
    drop.current = () => {
      stop();
      if (current) setDrag(null);
      current = null;
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
  };

  const styleOf = (slot: number): CSSProperties | undefined => {
    if (!drag) return undefined;
    const lifted = slot === drag.slot && !drag.settling;
    return {
      transform: `translateX(${shiftOf(drag, slot)}px)${lifted ? " scale(1.06)" : ""}`,
      transition: lifted ? "none" : SPRING,
      zIndex: slot === drag.slot ? 3 : undefined,
    };
  };

  return {
    press,
    styleOf,
    lifted: drag && !drag.settling ? drag.slot : undefined,
    // A drag ends in a click on the card it started on: that click is not one.
    swallowClick: () => {
      const was = swallow.current;
      swallow.current = false;
      return was;
    },
  };
}

// useFollowPlaying keeps the current shot's card in sight (PRD v0.2 M6-2):
// whenever the card the playhead is in changes, playing, a card clicked or
// the playhead dragged alike, and it is not wholly in the row's view, the
// row scrolls the least that shows it. It answers the row of cards to put
// the ref on.
function useFollowPlaying(shots: readonly Shot[] | undefined) {
  const row = useRef<HTMLDivElement>(null);
  const current = useCut((state) => shotAt(shots, state.playhead)?.slot);
  useEffect(() => {
    const view = row.current;
    const column = current === undefined ? null : view?.querySelector<HTMLElement>(`[data-slot="${current}"]`);
    if (!view || !column) return;
    const shown = view.getBoundingClientRect();
    const box = column.getBoundingClientRect();
    // Wider than the row, or off its left side: its left edge to the row's.
    if (box.left < shown.left || box.width > shown.width) view.scrollLeft += box.left - shown.left;
    else if (box.right > shown.right) view.scrollLeft += box.right - shown.right;
  }, [current]);
  return row;
}

// Playhead is the orange line in the shot it is in, down the column's
// band and card: only that column redraws as the film plays.
function Playhead({ shot, last }: { shot: Shot; last: boolean }) {
  const at = useCut((state) => fractionIn(shot, state.playhead, last));
  if (at === null) return null;
  return <span className={styles.playhead} style={{ left: `${at * 100}%` }} data-drag data-playhead aria-hidden />;
}
