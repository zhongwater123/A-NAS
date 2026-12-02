import type { Project } from "../../api/client";
import { useGenerate, useProjectFiles } from "../../app/features";
import { useNav } from "../../app/nav";
import { ActionButton } from "../../ui/ActionButton";
import { messages } from "../../ui/messages";
import { Slot } from "../../ui/Slot";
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
  const { noneHere } = useProjectFiles(work);
  const allRead = work.state === "pending" && work.files.every((file) => file.read);
  const chosen = work.files.filter((file) => file.selected).length;
  // Without the files in this tab there is nothing to upload: the top bar
  // asks for them again (2026-12-02 用户决定).
  const ready = allRead && chosen > 0 && !noneHere;
  return (
    <div className={styles.page}>
      <header className={styles.topBar}>
        <button type="button" className={styles.back} onClick={nav.toStart}>
          {messages.back}
        </button>
        <h1>{work.name}</h1>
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
            <Slot id="M4-5">
              <ActionButton onClick={() => void generate.start()} disabled={generate.starting || !ready}>
                {messages.startGenerating}
              </ActionButton>
              {/* Generating waits for every file to be read, and wants one selected. */}
              {allRead && chosen === 0 && <p className={own.hint}>{messages.selectAtLeastOne}</p>}
            </Slot>
          </div>
        </div>
      </div>
    </div>
  );
}
