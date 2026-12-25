// What the ViewModel tells the member (docs/specs/videocut-web-layers.md,
// 事件): app/ never says it in words, nor shows a toast; it sends an
// Announcement, data only, and the View (Announcer.tsx) decides what it says
// and how. Named apart from the page's tracked events (app/cut/track.ts) and the
// desktop's notices (app/shell/notices.ts).
//
// One channel a 剪辑中心 window, made with its providers (VenusProviders.tsx)
// and given to app/ by context: useAnnounce sends, useAnnouncements listens.
// Sent while nothing listens, an announcement waits, and goes out in order
// once the Announcer listens, so what is sent as the window mounts is not lost.
import { createContext, useContext, useEffect, useEffectEvent } from "react";

import type { Project } from "../../api/client";
import type { Failure } from "../../model/errors";

export { type Failure, failureOf } from "../../model/errors";

/** Why a change to the work is held back (useCutStore's refusal). */
export type Refusal = "busy" | "sample" | "readOnly" | "notMade";

/** An edit that says it is done (PRD A.3 has a line for it). */
export type EditDone =
  | "replace"
  | "remove"
  | "move_shot"
  | "reorder_parts"
  | "place"
  | "place_uploaded"
  | "undo"
  | "redo";

export type ExportFailureReason = NonNullable<Project["exportFailure"]>["reason"];

export type Announcement =
  // An edit made: slot is the shot replaced or filled, to where a shot was moved.
  | { kind: "edited"; edit: EditDone; slot?: number; to?: number }
  // A swap of parts that left slots without a new beat, or anchors out.
  | { kind: "unfilled"; count: number }
  | { kind: "anchorsLeftOut"; count: number }
  | { kind: "nothingToUndo" }
  | { kind: "nothingToRedo" }
  | { kind: "refused"; reason: Refusal }
  // A request refused: the View says it through ui/errors.ts.
  | { kind: "failed"; failure: Failure }
  | { kind: "generated" }
  | { kind: "fewAssets" }
  // Too few good pictures for the length asked for, or for even the shortest.
  | { kind: "shortened" }
  | { kind: "fewGoodPictures" }
  | { kind: "skipped"; count: number }
  // An export done and downloading, as name if given: the View offers it again (downloadFilm).
  | { kind: "exported"; workId: string; size?: number; name?: string }
  // retries counts the retries before this failure; retry is the command its 重试 runs.
  | { kind: "exportFailed"; reason: ExportFailureReason; retries: number; retry: () => void }
  | { kind: "refreshed" }
  | { kind: "resumeSelectionChanged" }
  | { kind: "resumeNeedsOriginal" }
  // Files left out when files were added: each count that is not 0 is said, in this order.
  | { kind: "filesSkipped"; format: number; tooLarge: number; overLimit: number; unreadable: number; skipped: number }
  // A project not made: a limit reached is said, any other failure in general.
  | { kind: "createFailed"; failure: Failure }
  | { kind: "footageInterrupted" }
  | { kind: "footageKept"; slot: number }
  | { kind: "playTrouble"; trouble: "song" | "picture" };

export type Announce = (announcement: Announcement) => void;

export interface AnnouncementChannel {
  send: Announce;
  listen: (listener: Announce) => () => void;
}

/** createAnnouncements makes a window's channel: sent at once to a listener, or kept until one listens. */
export function createAnnouncements(): AnnouncementChannel {
  const waiting: Announcement[] = [];
  const listeners = new Set<Announce>();
  return {
    send(announcement) {
      if (listeners.size === 0) return void waiting.push(announcement);
      for (const listener of listeners) listener(announcement);
    },
    listen(listener) {
      listeners.add(listener);
      for (const announcement of waiting.splice(0)) listener(announcement);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

// Outside a window's providers (a hook tested alone), nothing is said, as a
// toast was not without its provider.
const unheard: AnnouncementChannel = { send: () => undefined, listen: () => () => undefined };
const AnnouncementContext = createContext<AnnouncementChannel>(unheard);
export const AnnouncementProvider = AnnouncementContext.Provider;

/** The function that tells the member something; the same while the window is. */
export const useAnnounce = (): Announce => useContext(AnnouncementContext).send;

/** listener hears each announcement of the window, in order: the View's Announcer. */
export function useAnnouncements(listener: Announce) {
  const channel = useContext(AnnouncementContext);
  const heard = useEffectEvent(listener);
  useEffect(() => channel.listen((announcement) => heard(announcement)), [channel]);
}
