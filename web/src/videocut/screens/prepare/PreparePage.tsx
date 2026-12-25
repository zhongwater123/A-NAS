import { useState } from "react";

import type { Project } from "../../api/client";
import { useGenerate, useLocalFiles, useSelection } from "../../app/features";
import { importingFiles } from "../../app/importBatch";
import { missingSelectedCount } from "../../app/localImport";
import { usePreview } from "../../app/resources";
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
  const generate = useGenerate(work.id);
  const song = usePreview("song");
  const { batches, entries } = useLocalFiles();
  const [askStars, setAskStars] = useState(false);
  const selection = useSelection(work.id);
  const toast = useToast();
  const omitted = work.files.filter((f) => f.starred && !f.selected);
  const includeStars = async () => {
    setAskStars(false);
    const saved = await selection.change(omitted.map((f) => ({ fileId: f.id, selected: true })));
    if (!saved) return;
    if (missingSelectedCount(saved, entries)) {
      toast(messages.missingStarOriginal);
      return;
    }
    void generate.start();
  };
  const paused = Boolean(batches.get(work.id)?.paused);
  const importing = importingFiles(work, entries);
  const allRead = work.state === "pending" && !importing;
  const chosen = work.files.filter((file) => file.read && !file.readFailed && file.selected).length;
  const ready = allRead && chosen > 0 && !missingSelectedCount(work, entries);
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
            <DayOverview work={work} paused={paused} />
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
                disabled={generate.starting || selection.saving || !ready || uploadBlocked}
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
