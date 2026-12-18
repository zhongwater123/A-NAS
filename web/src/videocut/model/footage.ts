// 添加素材 · 本机文件 (M7-4): a video chosen on this computer goes to the
// member's photo library through #780's upload (album.ts) and is given to the
// project (POST .../assets without fileId). The same file chosen for two
// slots is uploaded once; let go by the last slot that wants it, its upload
// is canceled. Which slot waits, the page's lock, and what the member is
// told are app/cut/localFootage.ts's; so is reading the project's videos until
// one is analysed (a query of the page).
import { addFootage, type ProjectAsset } from "../api/client";
import { photoAlbum } from "./album";
import { type Failure, failureOf } from "./errors";
import { requestKey } from "./requestKey";

/** Why a video was not given to the project: its upload stopped, or the project refused it. */
export type FootageStop = { interrupted: true } | { refused: Failure };

// An upload of a file, shared by the slots waiting for it.
interface Sending {
  video: Promise<string>;
  users: number;
}

/** createFootageSender is one film page's uploads of videos from this computer. */
export function createFootageSender() {
  const sending = new Map<File, Sending>();

  // upload takes a file to the library, or finds it there (reuse), once for
  // all the slots that want it; let go by the last of them, it is canceled.
  const upload = (file: File): Promise<string> => {
    const known = sending.get(file);
    if (known) {
      known.users += 1;
      return known.video;
    }
    const entry: Sending = { users: 1, video: Promise.resolve("") };
    entry.video = (async () => {
      const [found] = await photoAlbum.known([file]);
      if (found) return found;
      // Let go while the library was asked: not queued at all.
      if (entry.users === 0) throw new Error("canceled");
      const [sent] = photoAlbum.upload([file]);
      return sent;
    })();
    // Settled, it is no longer an upload to share or cancel.
    const settled = () => {
      if (sending.get(file) === entry) sending.delete(file);
    };
    entry.video.then(settled, settled);
    sending.set(file, entry);
    return entry.video;
  };

  return {
    /**
     * send uploads file and gives it to workId's project, unless wanted says
     * it is no longer wanted by then. It answers the video's assetId once
     * given, undefined when no longer wanted, or rejects with a FootageStop.
     */
    async send(workId: string, file: File, wanted: () => boolean): Promise<string | undefined> {
      let assetId: string;
      try {
        assetId = await upload(file);
      } catch {
        throw { interrupted: true } satisfies FootageStop;
      }
      if (!wanted()) return undefined;
      // The upload is done: a refusal to give the video to the project (an
      // export begun meanwhile, the network) is not an upload interrupted.
      try {
        await addFootage(workId, assetId, requestKey());
      } catch (error) {
        throw { refused: failureOf(error) } satisfies FootageStop;
      }
      return assetId;
    },
    /** A slot no longer wants file while it uploads: the last to let go cancels its upload. */
    letGo(file: File) {
      const entry = sending.get(file);
      if (!entry) return;
      entry.users -= 1;
      if (entry.users > 0) return;
      sending.delete(file);
      photoAlbum.cancel([file]);
    },
  };
}

/** Where a video given to the project stands in its videos as last read: analysed, skipped, or not yet. */
export const analysisOf = (videos: readonly ProjectAsset[], assetId: string) =>
  videos.find((video) => video.assetId === assetId)?.analysis;
