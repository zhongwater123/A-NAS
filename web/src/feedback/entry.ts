// 问题反馈 opened from elsewhere on the page, such as a 反馈 button in an app's
// window (Venus's 作品卡 and 成片页): the same panel as the desktop's edge
// button, optionally with the description started for the member, such as
// "作品名·成片页". The desktop's FeedbackChannel answers; with none on the
// page there is nothing to open, and callers hide their button.
import { useEffect, useEffectEvent, useSyncExternalStore } from "react";

/** What a feedback opened from elsewhere is about; both parts are optional. */
export interface FeedbackAbout {
  /** The start of the description, such as a 作品's name. */
  text?: string;
  /** Where it was opened from, such as 列表 or 成片页. */
  source?: string;
}

// opener shows the panel; from is what to focus again when it closes, and
// prefill the description to start with, if any.
type Opener = (from: HTMLElement | undefined, prefill: string | undefined) => void;

let opener: Opener | undefined;
const listeners = new Set<() => void>();

function changed() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const available = () => opener !== undefined;

// The feedback API keeps only text, so where it was opened from goes into
// the text: "作品名·成片页" and a new line for the member to write on.
function prefillOf(about: FeedbackAbout | undefined) {
  const parts = [about?.text, about?.source].map((part) => part?.trim()).filter(Boolean);
  return parts.length ? `${parts.join("·")}\n` : undefined;
}

/**
 * Opens 问题反馈 and says whether it could: false when no desktop is on the
 * page. Buttons pass their click event's currentTarget so closing returns
 * focus to the trigger even when the browser did not focus it on click.
 *
 * With about, the description starts as "text·source" on its own line. That
 * replaces an empty draft or one still exactly as an earlier call filled it
 * in, and leaves anything the member wrote; an open panel stays open.
 */
export function openFeedback(about?: FeedbackAbout, trigger?: HTMLElement): boolean {
  if (!opener) return false;
  const focused = trigger ?? document.activeElement;
  opener(focused instanceof HTMLElement && focused !== document.body ? focused : undefined, prefillOf(about));
  return true;
}

/** Whether openFeedback has a panel to open, for showing a 反馈 button. */
export const useFeedbackAvailable = () => useSyncExternalStore(subscribe, available, available);

/** FeedbackChannel answers openFeedback while it is mounted. */
export function useFeedbackOpener(open: Opener) {
  const answer = useEffectEvent(open);
  useEffect(() => {
    const mine: Opener = (from, prefill) => answer(from, prefill);
    opener = mine;
    changed();
    return () => {
      // A later channel may have taken over; it keeps answering.
      if (opener !== mine) return;
      opener = undefined;
      changed();
    };
  }, []);
}
