import { useState } from "react";

import type { Project } from "../../api/client";
import { PrepareScreen, usePrepareScreen } from "../../app/prepare";
import { usePreview } from "../../app/shell";
import { waitsForUploadSlot } from "../../lib/pages";
import { ActionButton } from "../../ui/ActionButton";
import { ConfirmDialog } from "../../ui/ConfirmDialog";
import { messages } from "../../ui/messages";
import { useToast } from "../../ui/Toast";
import { VenusStar } from "../../ui/VenusMark";
import { DayOverview } from "./DayOverview";
import { ImportBar } from "./ImportBar";
import own from "./prepare.module.css";
import { AspectPicker, LengthPicker, MusicPicker, StylePicker } from "./Settings";

export function PreparePage({ work }: { work: Project }) {
  return (
    <PrepareScreen work={work}>
      <Prepare work={work} />
    </PrepareScreen>
  );
}

function Prepare({ work }: { work: Project }) {
  const { selection, generate, importing, paused, missingSelected, missingSelectedNow } = usePrepareScreen();
  const song = usePreview("song");
  const [askStars, setAskStars] = useState(false);
  // The omitted stars being selected, before 开始生成 goes on. Any other
  // selection still being saved leaves the button on: generating waits for it.
  const [including, setIncluding] = useState(false);
  const toast = useToast();
  const omitted = work.files.filter((f) => f.starred && !f.selected);
  const includeStars = async () => {
    setAskStars(false);
    setIncluding(true);
    const saved = await selection.change(omitted.map((f) => ({ fileId: f.id, selected: true })));
    setIncluding(false);
    if (!saved) return;
    if (missingSelectedNow(saved)) {
      toast(messages.missingStarOriginal);
      return;
    }
    void generate.start();
  };
  const allRead = work.state === "pending" && !importing;
  const chosen = work.files.filter((file) => file.read && !file.readFailed && file.selected).length;
  const ready = allRead && chosen > 0 && !missingSelected;
  const uploadBlocked = allRead && waitsForUploadSlot(work);
  return (
    <div className={own.page}>
      <ImportBar work={work} />
      {askStars && omitted.length > 0 && (
        <ConfirmDialog
          title={messages.starsTitle}
          message={messages.starsMessage(omitted.length)}
          cancel={messages.adjustStars}
          confirm={messages.includeStars}
          confirmTone="primary"
          onCancel={() => setAskStars(false)}
          onConfirm={() => void includeStars()}
        />
      )}
      <div className={own.prepare}>
        <div className={own.body} inert={generate.starting}>
          <div className={own.files}>
            <DayOverview work={work} />
          </div>
          <aside className={own.settings} aria-label={messages.settingsTitle}>
            <MusicPicker work={work} locked={generate.starting} />
            <h2 className={own.settingsHead}>{messages.settingsTitle}</h2>
            <AspectPicker work={work} />
            <LengthPicker work={work} />
            <StylePicker work={work} />
            <div className={own.generate}>
              {/* Generating waits for every file to be read, and wants one selected. */}
              {allRead && chosen === 0 && <p className={own.hint}>{messages.selectAtLeastOne}</p>}
              {uploadBlocked && <p className={own.hint}>{messages.uploadBusy}</p>}
              <ActionButton
                className={own.primary}
                onClick={() => {
                  song.stop();
                  if (omitted.some((f) => f.readFailed || f.missingOnResume)) toast(messages.missingStarOriginal);
                  else if (omitted.length) setAskStars(true);
                  else void generate.start();
                }}
                disabled={generate.starting || including || !ready || uploadBlocked}
              >
                {!importing && <VenusStar />}
                {importing ? (paused ? messages.waitForResume : messages.waitForImport) : messages.startGenerating}
              </ActionButton>
            </div>
          </aside>
        </div>
      </div>
    </div>
  );
}
