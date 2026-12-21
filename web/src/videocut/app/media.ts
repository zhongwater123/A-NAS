// Where the page loads a project's media from: frames for shot cards and
// candidates, the preview's song and pictures, and the exported film. The
// page gets these from here, never from api/.
import { fileThumbnailURL, filmURL, projectSongURL, proxyURL, frameURL as served, songAudioURL } from "../api/client";
import { megabytes } from "../lib/size";
import { messages } from "../ui/messages";
import type { useToast } from "../ui/Toast";

export { fileThumbnailURL, filmURL, projectSongURL, proxyURL, songAudioURL };

// downloadFilm starts the download of a project's exported film, named by
// the server (作品名.mp4). A browser may block it without saying so, and the
// page cannot know, so whatever starts it offers it again
// (docs/specs/venus-cut.md#导出与反馈m9).
export function downloadFilm(workId: string, name?: string) {
  const link = document.createElement("a");
  link.href = filmURL(workId, name);
  link.download = name ? `${name}.mp4` : "";
  link.click();
}

// downloadTold starts the download of a project's exported film and says so,
// with the toast's 点此下载 to start it again. The contract lets a film come
// without its size: then none is said, not 0 MB. The size is in MB as the
// PRD writes it (lib/size.ts), not the desktop's MiB.
export function downloadTold(
  toast: ReturnType<typeof useToast>,
  workId: string,
  size: number | undefined,
  name?: string,
) {
  downloadFilm(workId, name);
  toast(messages.exported(size === undefined ? undefined : megabytes(size)), {
    label: messages.downloadHere,
    run: () => downloadFilm(workId, name),
  });
}

// In the Fake preview's build the stand-ins answer fetch, which an <img>
// does not use. VideoCut serves a project's own frames (#885), but not the
// sample's yet (its videos are made with it, #852 G7: 501), so the sample's
// frame is drawn here instead: the video and the time it shows, enough to
// tell one frame from another.
function drawnFrame(assetId: string, seconds: number): string {
  const label = `${assetId} · ${seconds.toFixed(1)}s`.replace(/[<&>]/g, "");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 180"><rect width="320" height="180" fill="#2a2f37"/><text x="160" y="96" fill="#9aa1ab" font-size="16" text-anchor="middle">${label}</text></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

const standIns = import.meta.env.VITE_VIDEOCUT_STANDINS === "1";

// The sample's id, the same for every member (VideoCut's app.VenusSampleID).
const SAMPLE = "sample";

// frameURL is a frame of one of the project's videos, seconds in.
export const frameURL = (workId: string, assetId: string, seconds = 0) =>
  standIns && workId === SAMPLE ? drawnFrame(assetId, seconds) : served(workId, assetId, Math.round(seconds * 1000));
