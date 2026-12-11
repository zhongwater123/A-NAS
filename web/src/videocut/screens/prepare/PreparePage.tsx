import type { Project } from "../../api/client";
import { useGenerate, useNoneHere } from "../../app/features";
import { useNav } from "../../app/nav";
import { waitsForUploadSlot } from "../../lib/pages";
import { ActionButton } from "../../ui/ActionButton";
import { ExitFullScreen } from "../../ui/ExitFullScreen";
import { messages } from "../../ui/messages";
import styles from "../layout.module.css";
import { AddFiles } from "./AddFiles";
import { DayOverview } from "./DayOverview";
import { ImportStatus } from "./ImportStatus";
import own from "./prepare.module.css";
import { AspectPicker, FilmLength, MusicPicker, StylePicker } from "./Settings";

// The prepare page (M3, M4): the files by day on the left (M3-3, M3-4), the
// settings on the right; the import's progress and failures under the top
// bar (M3-1, M3-2).
export function PreparePage({ work }: { work: Project }) {
  const nav = useNav();
  const generate = useGenerate(work.id);
  const noneHere = useNoneHere(work);
  const allRead = work.state === "pending" && work.files.every((file) => file.read);
  const chosen = work.files.filter((file) => file.selected).length;
  // Without the files in this tab there is nothing to upload: the top bar
  // asks for them again (2026-12-02 用户决定).
  const ready = allRead && chosen > 0 && !noneHere;
  const uploadBlocked = allRead && waitsForUploadSlot(work);
  return (
    <div className={styles.page}>
      <header className={styles.topBar}>
        <button type="button" className={styles.back} onClick={nav.toStart}>
          {messages.back}
        </button>
        <h1>{work.name}</h1>
        <ExitFullScreen />
      </header>
      <div className={styles.prepare}>
        <div className={styles.row}>
          <ImportStatus work={work} />
        </div>
        <div className={styles.prepareBody}>
          <div className={`${styles.column} ${own.files}`}>
            <DayOverview work={work} />
            <AddFiles work={work} />
          </div>
          <div className={styles.column}>
            <MusicPicker work={work} />
            <AspectPicker work={work} />
            <FilmLength work={work} />
            <StylePicker work={work} />
            <div className={own.generate}>
              <ActionButton
                onClick={() => void generate.start()}
                disabled={generate.starting || !ready || uploadBlocked}
              >
                {messages.startGenerating}
              </ActionButton>
              {uploadBlocked && <p className={own.hint}>{messages.uploadBusy}</p>}
              {/* Generating waits for every file to be read, and wants one selected. */}
              {allRead && chosen === 0 && <p className={own.hint}>{messages.selectAtLeastOne}</p>}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
