// Where the page loads a project's media from: frames for shot cards and
// candidates, the preview's song and pictures, and the exported film. The
// page gets these from here, never from api/.
import { fileThumbnailURL, filmURL, projectSongURL, proxyURL, frameURL as served, songAudioURL } from "../api/client";

export { fileThumbnailURL, filmURL, projectSongURL, proxyURL, songAudioURL };

// downloadFilm starts the download of a project's exported film, named by
// the server (作品名.mp4). A browser may block it without saying so, and the
// page cannot know, so whatever starts it offers it again: the announcement
// exported, whose toast's 点此下载 calls this (docs/specs/venus-cut.md#导出与反馈m9).
export function downloadFilm(workId: string) {
  const link = document.createElement("a");
  link.href = filmURL(workId);
  link.download = "";
  link.click();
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
