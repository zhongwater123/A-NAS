// Announcer says what the ViewModel announces (app/shell/announce.ts): it alone
// turns an announcement into words, from ui/messages/, and into a toast,
// with the action a toast offers. One a window, inside its toasts
// (VenusProviders.tsx). Every kind is said: a kind left out fails the type check.
import { type Announcement, downloadFilm, useAnnouncements } from "./app/shell";
import { megabytes } from "./lib/size";
import { exportFailureText, failureText, limitText } from "./ui/errors";
import { messages } from "./ui/messages";
import { useToast } from "./ui/Toast";

type Toast = ReturnType<typeof useToast>;

const refusals = {
  busy: messages.busy,
  sample: messages.sampleReadOnly,
  readOnly: messages.readOnly,
  notMade: messages.notMade,
} as const;

// What an edit says when done (PRD A.3). 已导入素材 put in (M7-4) says
// 已替换镜头 N, as the prototype's addFromLib (replaceAt) does (the user's
// decision of 12-04); a video from this computer, put in once uploaded and
// analysed, says 新素材已放进镜头 N (the prototype's addLocalFile).
function editText({ edit, slot = 0, to = 0 }: Extract<Announcement, { kind: "edited" }>): string {
  switch (edit) {
    case "replace":
    case "place":
      return messages.done.replace(slot);
    case "place_uploaded":
      return messages.done.place(slot);
    case "remove":
      return messages.done.remove();
    case "move_shot":
      return messages.done.move_shot(to);
    case "reorder_parts":
      return messages.done.reorder_parts();
    case "undo":
      return messages.undone;
    case "redo":
      return messages.redone;
  }
}

function say(toast: Toast, announcement: Announcement) {
  switch (announcement.kind) {
    case "edited":
      return toast(editText(announcement));
    case "unfilled":
      return toast(messages.unfilled(announcement.count));
    case "anchorsLeftOut":
      return toast(messages.anchorsLeftOut(announcement.count));
    case "nothingToUndo":
      return toast(messages.nothingToUndo);
    case "nothingToRedo":
      return toast(messages.nothingToRedo);
    case "refused":
      return toast(refusals[announcement.reason]);
    case "failed":
      return toast(failureText(announcement.failure));
    case "generated":
      return toast(messages.generated);
    case "fewAssets":
      return toast(messages.fewAssets);
    case "shortened":
      return toast(messages.shortened);
    case "fewGoodPictures":
      return toast(messages.fewGoodPictures);
    case "skipped":
      return toast(messages.skipped(announcement.count));
    case "exported": {
      // The contract lets a film come without its size: then none is said,
      // not 0 MB. The size is in MB as the PRD writes it (lib/size.ts), not
      // the desktop's MiB. 点此下载 starts the download again.
      const { workId, size, name } = announcement;
      return toast(messages.exported(size === undefined ? undefined : megabytes(size)), {
        label: messages.downloadHere,
        run: () => downloadFilm(workId, name),
      });
    }
    case "exportFailed":
      // Always with 重试 (M9-4).
      return toast(exportFailureText(announcement), { label: messages.retry, run: announcement.retry });
    case "refreshed":
      return toast(messages.refreshed);
    case "resumeSelectionChanged":
      return toast(messages.resumeSelectionChanged);
    case "resumeNeedsOriginal":
      return toast(messages.resumeNeedsOriginal);
    case "filesSkipped": {
      const { format, tooLarge, overLimit, unreadable, skipped } = announcement;
      if (format) toast(messages.skippedFormat(format));
      if (tooLarge) toast(messages.skippedLarge(tooLarge));
      if (overLimit) toast(messages.reachedLimit(overLimit));
      if (unreadable) toast(messages.resumeExtraUnreadable(unreadable));
      if (skipped) toast(messages.resumeSkipped(skipped));
      return;
    }
    case "createFailed":
      return toast(limitText(announcement.failure) ?? messages.createFailed);
    case "footageInterrupted":
      return toast(messages.footageInterrupted);
    case "footageKept":
      return toast(messages.footageKept(announcement.slot));
    case "playTrouble":
      // A song that fails to play pauses, and says so (the user's default of
      // 12-04); a shot's picture failing a third time or more says to contact us (M6-1).
      return toast(announcement.trouble === "song" ? messages.songFailed : messages.tooManyRetries);
    default:
      return announcement satisfies never;
  }
}

export function Announcer() {
  const toast = useToast();
  useAnnouncements((announcement) => say(toast, announcement));
  return null;
}
