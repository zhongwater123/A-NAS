// The shot the 精修 page adjusts (docs/specs/venus-cut.md#定位试看和应用):
// the one under the playhead, except that while the film plays, or the
// playhead is dragged, it stays the one chosen before, so that its
// candidates, what is typed and a trial last through the cuts.
import { useLayoutEffect, useState } from "react";

import type { Shot, Timeline } from "../../api/client";
import { shotAt } from "../../lib/shots";
import { useCut, useCutStore } from "./cutStore";
import { usePlayer, usePlayerView } from "./player";

export interface Selection {
  selected: Shot; // the one adjusted
  showing: Shot; // the one under the playhead, in the preview
  stay: () => void; // pauses the film on the selected shot: back at its start, if it played on to another
}

/**
 * Mounted once by the 精修 page, whose selectedSlot it writes. An edit, an
 * undo or a redo puts the playhead at the shot it changed, which is selected
 * even while the film plays; another shot selected, or the film changed,
 * drops the trial.
 */
export function useSelection(workId: string, timeline: Timeline): Selection {
  const store = useCutStore();
  const { pause } = usePlayer(workId);
  const { playing } = usePlayerView();
  const dragging = useCut((state) => state.dragging);
  const showing = useCut((state) => shotAt(timeline.shots, state.playhead)) ?? timeline.shots[0];
  // The editor writes its revision along with the playhead; the shots of
  // that revision may come a moment later.
  const edited = useCut((state) => (state.history.revision === timeline.revision ? timeline.revision : undefined));
  const [followed, setFollowed] = useState(edited);
  const [slot, setSlot] = useState(showing.slot);
  const landed = edited !== undefined && edited !== followed;
  const follows = landed || !(playing || dragging);
  // Settled as it is drawn, not in the store's listeners: a pause and the
  // seek after it are one step, and the shot between them is never selected.
  if (landed) setFollowed(edited);
  if (follows && slot !== showing.slot) setSlot(showing.slot);
  const selected = follows ? showing : (timeline.shots.find((shot) => shot.slot === slot) ?? showing);
  useLayoutEffect(() => {
    store.set({ selectedSlot: selected.slot, trial: undefined, trialPosition: undefined });
  }, [store, selected.slot, timeline.revision]);
  const stay = () => {
    pause();
    if (shotAt(timeline.shots, store.get().playhead)?.slot !== selected.slot) store.set({ playhead: selected.start });
  };
  return { selected, showing, stay };
}
