// Where the page loads a project's media from (model/media.ts), passed on
// to the pages, and downloading the exported film.
import { filmURL } from "../../model/media";

export {
  fileThumbnailURL,
  filmURL,
  frameURL,
  projectSongURL,
  proxyURL,
  releaseMedia,
  songAudioURL,
} from "../../model/media";

// downloadFilm starts the download of a project's exported film, named by
// the server (作品名.mp4) unless name is given. A browser may block it without saying so, and the
// page cannot know, so whatever starts it offers it again: the announcement
// exported, whose toast's 点此下载 calls this (docs/specs/venus-cut.md#导出与反馈m9).
export function downloadFilm(workId: string, name?: string) {
  const link = document.createElement("a");
  link.href = filmURL(workId, name);
  link.download = name ? `${name}.mp4` : "";
  link.click();
}
