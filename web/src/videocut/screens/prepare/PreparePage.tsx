import type { Project } from "../../api/client";
import { useGenerate, useLocalFiles, useNoneHere } from "../../app/features";
import { usePreview } from "../../app/resources";
import { waitsForUploadSlot } from "../../lib/pages";
import { ActionButton } from "../../ui/ActionButton";
import { messages } from "../../ui/messages";
import styles from "../layout.module.css";
import { DayOverview } from "./DayOverview";
import { ImportBar } from "./ImportBar";
import own from "./prepare.module.css";
import { AspectPicker, MusicPicker, StylePicker } from "./Settings";

export function PreparePage({ work }: { work: Project }) {
  const generate = useGenerate(work.id);
  const song = usePreview("song");
  const { batches, entries } = useLocalFiles();
  const paused = Boolean(batches.get(work.id)?.paused);
  const importing =
    work.files.some((file) => !file.read) ||
    entries.some((e) => e.projectId === work.id && (e.state === "waiting" || e.state === "reading"));
  const noneHere = useNoneHere(work);
  const allRead = work.state === "pending" && !importing;
  const chosen = work.files.filter((file) => file.read && !file.readFailed && file.selected).length;
  // Without the files in this tab there is nothing to upload: the top bar
  // asks for them again (2026-12-02 用户决定).
  const ready = allRead && chosen > 0 && !noneHere;
  const uploadBlocked = allRead && waitsForUploadSlot(work);
  return (
    <div className={styles.page} style={{ gridTemplateRows: "minmax(64px,auto) minmax(0,1fr)" }}>
      <ImportBar work={work} />
      <div className={own.prepare}>
        <div className={own.body} inert={generate.starting}>
          <div className={own.files}>
            <DayOverview work={work} paused={paused} />
          </div>
          <aside className={own.settings} aria-label={messages.settingsTitle}>
            <MusicPicker work={work} locked={generate.starting} />
            <h2 className={own.settingsHead}>{messages.settingsTitle}</h2>
            <AspectPicker work={work} />
            <StylePicker work={work} />
            <div className={own.generate}>
              {/* Generating waits for every file to be read, and wants one selected. */}
              {allRead && chosen === 0 && <p className={own.hint}>{messages.selectAtLeastOne}</p>}
              {uploadBlocked && <p className={own.hint}>{messages.uploadBusy}</p>}
              <ActionButton
                className={own.primary}
                onClick={() => {
                  song.stop();
                  void generate.start();
                }}
                disabled={generate.starting || !ready || uploadBlocked}
              >
                {importing ? (paused ? messages.waitForResume : messages.waitForImport) : messages.startGenerating}
              </ActionButton>
            </div>
          </aside>
        </div>
      </div>
    </div>
  );
}
