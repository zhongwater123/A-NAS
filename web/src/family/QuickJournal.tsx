import { ImagePlus } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useRef, useState } from "react";

import { addRecord, type FamilyBaby, type FamilyRecord, familyError, requestKey } from "./api";
import { useFamily } from "./context";
import { useDraft } from "./drafts";
import styles from "./family.module.css";
import { today } from "./format";
import { MemberFace } from "./parts";

// QuickJournal writes a journal entry for today at the top of the timeline
// without a dialog: one line that opens up as it is written. Ctrl+Enter
// saves; adding photos takes the text into the full composer.
export function QuickJournal({
  baby,
  onAdded,
  onMore,
}: {
  baby: FamilyBaby;
  onAdded: (record: FamilyRecord) => void;
  // onMore continues the entry in the full composer, and has saved called
  // once it was saved there; given up there, the line keeps the text.
  onMore: (text: string, saved: () => void) => void;
}) {
  const family = useFamily();
  const me = family.overview.members.find((member) => member.accountId === family.userId);
  // One key per entry, made once rather than on every render.
  const [entry, setEntry] = useDraft(`journal/${baby.id}`, () => ({ text: "", key: requestKey() }));
  const { text } = entry;
  const setText = (value: string) => setEntry((current) => ({ ...current, text: value }));
  const [open, setOpen] = useState(() => Boolean(text));
  const [busy, setBusy] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);

  const close = () => {
    setOpen(false);
    field.current?.blur();
  };
  // begin empties the line for the next entry.
  const begin = () => {
    setEntry(() => ({ text: "", key: requestKey() }));
    close();
  };
  const save = async () => {
    const value = text.trim();
    if (!value || busy) return;
    setBusy(true);
    try {
      const record = await addRecord(baby.id, {
        kind: "journal",
        text: value,
        occurredOn: today(),
        requestKey: entry.key,
      });
      // The board may have been left and come back to meanwhile, and the line
      // written on: that is another entry.
      setEntry((current) => ({ text: current === entry ? "" : current.text, key: requestKey() }));
      close();
      onAdded(record);
    } catch (caught) {
      family.toast({ text: familyError(caught), tone: "error" });
    }
    setBusy(false);
  };

  return (
    <motion.div className={`${styles.fcQuickJournal} ${open ? styles.open : ""}`} layout transition={{ duration: 0.2 }}>
      {me && <MemberFace accountId={me.accountId} username={me.username} className={styles.fcFace} />}
      <div className={styles.fcQuickJournalBody}>
        <textarea
          ref={field}
          className={styles.fcQuickJournalField}
          rows={open ? 3 : 1}
          maxLength={5000}
          placeholder={`写${baby.nickname || baby.name}的日志`}
          aria-label="写日志"
          value={text}
          disabled={busy}
          onFocus={() => setOpen(true)}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
              event.preventDefault();
              void save();
            } else if (event.key === "Escape" && !text.trim()) {
              close();
            }
          }}
        />
        <AnimatePresence>
          {open && (
            <motion.div
              className={styles.fcQuickJournalActions}
              initial={{ opacity: 0, y: -6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -6 }}
              transition={{ duration: 0.18 }}
            >
              <button type="button" className={styles.fcLink} onClick={() => onMore(text, begin)} disabled={busy}>
                <ImagePlus size={14} /> 加照片
              </button>
              <span className={styles.fcGrow} />
              <small>Ctrl + Enter 保存</small>
              <button
                type="button"
                className={styles.fcSecondary}
                onClick={() => {
                  setText("");
                  close();
                }}
                disabled={busy}
              >
                取消
              </button>
              <button
                type="button"
                className={styles.fcPrimary}
                onClick={() => void save()}
                disabled={busy || !text.trim()}
              >
                {busy ? "正在保存…" : "保存"}
              </button>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </motion.div>
  );
}
