// The film page's events (M10, model/track.ts sends them): useTracking
// keeps the page's opening, leaving and time shown, and an export seen to
// end. trackPick is passed on to the pages.
import { useEffect, useRef } from "react";

import type { Project } from "../../api/client";
import { exportDoneAt, exportEnded, openTracking } from "../../model/track";

export { trackPick } from "../../model/track";

/**
 * useTracking tracks the film page of a work while it shows (page.enter,
 * page.leave, heartbeat): the page left, the tab closed (pagehide) and back
 * from the browser's cache (pageshow) too. An export seen to end on it is
 * export.done or export.fail. The film page mounts it once.
 */
export function useTracking(work: Project) {
  const { id } = work;
  const state = useRef(work.state);
  useEffect(() => {
    state.current = work.state;
  }, [work.state]);
  useEffect(() => {
    let close: (() => void) | undefined = openTracking(id, state.current);
    const leave = () => {
      close?.();
      close = undefined;
    };
    const back = (event: PageTransitionEvent) => {
      if (event.persisted) close ??= openTracking(id, state.current);
    };
    window.addEventListener("pagehide", leave);
    window.addEventListener("pageshow", back);
    return () => {
      window.removeEventListener("pagehide", leave);
      window.removeEventListener("pageshow", back);
      leave();
    };
  }, [id]);

  // An export is done when the film's exportedAt is new, and failed when its
  // exportFailure is (as app/shell/workAnnouncements.ts tells them). A film 导出 answered
  // with, new to the page, was kept done already (useExport).
  const before = useRef<Project | undefined>(undefined);
  useEffect(() => {
    const last = before.current?.id === work.id ? before.current : undefined;
    before.current = work;
    if (!last) return;
    const exportedAt = work.film?.exportedAt;
    if (exportedAt && exportedAt !== last.film?.exportedAt && exportedAt !== exportDoneAt(work.id))
      exportEnded(work.id, "export.done", { bytes: work.film?.size });
    const failed = work.exportFailure;
    if (failed && failed.at !== last.exportFailure?.at) {
      exportEnded(work.id, "export.fail", { reason: failed.reason, retries: failed.retries });
    }
  }, [work]);
}
