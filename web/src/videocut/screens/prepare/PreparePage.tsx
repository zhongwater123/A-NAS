import type { Project } from "../../api/client";
import { PrepareScreen, usePrepareScreen } from "../../app/prepare";
import { useNav } from "../../app/shell";
import { waitsForUploadSlot } from "../../lib/pages";
import { ActionButton } from "../../ui/ActionButton";
import { ExitFullScreen } from "../../ui/ExitFullScreen";
import { messages } from "../../ui/messages";
import styles from "../layout.module.css";
import { AddFiles } from "./AddFiles";
import { DayOverview } from "./DayOverview";
import { ImportStatus } from "./ImportStatus";
import own from "./prepare.module.css";
import { AspectPicker, MusicPicker, StylePicker } from "./Settings";

// The prepare page (M3, M4), laid out as the HTML prototype's
// (prototype-desktop-v3.html, 用户 12-11): the import's progress and
// failures under the top bar (M3-1, M3-2); the files by day on the left
// (M3-3) with 添加素材 floating over them (M3-4); 设置 on the right, 360
// wide, with 开始生成 at its foot (M4).
export function PreparePage({ work }: { work: Project }) {
  return (
    <PrepareScreen work={work}>
      <Prepare work={work} />
    </PrepareScreen>
  );
}

function Prepare({ work }: { work: Project }) {
  const nav = useNav();
  const { generate, noneHere } = usePrepareScreen();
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
      <div className={own.prepare}>
        <ImportStatus work={work} />
        <div className={own.body}>
          <div className={own.files}>
            <DayOverview work={work} />
          </div>
          <AddFiles work={work} />
          <aside className={own.settings} aria-label={messages.settingsTitle}>
            <h2 className={own.settingsHead}>{messages.settingsTitle}</h2>
            <MusicPicker work={work} />
            <AspectPicker work={work} />
            <StylePicker work={work} />
            <div className={own.generate}>
              {/* Generating waits for every file to be read, and wants one selected. */}
              {allRead && chosen === 0 && <p className={own.hint}>{messages.selectAtLeastOne}</p>}
              {uploadBlocked && <p className={own.hint}>{messages.uploadBusy}</p>}
              <ActionButton
                className={own.primary}
                onClick={() => void generate.start()}
                disabled={generate.starting || !ready || uploadBlocked}
              >
                {messages.startGenerating}
              </ActionButton>
            </div>
          </aside>
        </div>
      </div>
    </div>
  );
}
