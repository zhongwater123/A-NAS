import { useEffect, useRef, useState } from "react";

import { afterFailedWrite, rereadLabel } from "../api/unanswered";
import { addRecord, type FamilyRecord, familyMessages, getRecord, listRecords, updateRecord } from "./api";
import styles from "./family.module.css";
import { longDate } from "./format";

type Words = Pick<FamilyRecord, "text" | "occurredOn">;
const sameWords = (a: Words, b: Words) => a.text === b.text && a.occurredOn === b.occurredOn;
type Note = { text: string; heading?: string; records?: FamilyRecord[]; retry?: () => void };

// The editor renders these fields from the reply. Do not let an incomplete
// record unmount the dialog while there are still unsaved words in it.
function canShowWords(row: FamilyRecord): boolean {
  if (
    typeof row?.id !== "string" ||
    !row.id ||
    typeof row.text !== "string" ||
    typeof row.occurredOn !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(row.occurredOn)
  )
    return false;
  const date = new Date(row.occurredOn);
  return !Number.isNaN(date.valueOf()) && date.toISOString().slice(0, 10) === row.occurredOn;
}

function isJournalReadback(row: FamilyRecord, babyId: string): boolean {
  return (
    canShowWords(row) &&
    row.babyId === babyId &&
    row.kind === "journal" &&
    Number.isSafeInteger(row.version) &&
    row.version >= 1
  );
}

// One open editor keeps one creation key. The store returns the record as it
// is now for a repeated key, not necessarily what this click submitted.
export function useJournalSave(babyId: string, authorId: string, key: string, editing?: FamilyRecord) {
  const first = useRef<Words | null | undefined>(undefined);
  const [original, setOriginal] = useState<FamilyRecord>();
  const [note, setNote] = useState<Note>();
  const [reading, setReading] = useState(false);
  const life = useRef<AbortController | undefined>(undefined);
  useEffect(() => {
    const controller = new AbortController();
    life.current = controller;
    return () => controller.abort();
  }, []);

  const target = editing ?? original;

  async function explain(error: unknown, cancelled: AbortSignal) {
    if (cancelled.aborted) return;
    setReading(true);
    let records: FamilyRecord[] | undefined;
    const failed = await afterFailedWrite(
      error,
      async (signal) => {
        if (target) {
          const row = await getRecord(target.id, signal);
          if (
            !isJournalReadback(row, babyId) ||
            row.id !== target.id ||
            row.authorId !== target.authorId ||
            row.version < target.version
          )
            throw new Error();
          records = [row];
        } else {
          const page = await listRecords(babyId, "", "journal", signal);
          if (!Array.isArray(page?.records) || page.records.some((row) => !isJournalReadback(row, babyId)))
            throw new Error();
          records = page.records;
        }
      },
      { domain: familyMessages, cancelled, shown: target ? "原日记" : "列表" },
    );
    if (cancelled.aborted) return;
    setReading(false);
    setNote({
      text: failed.text,
      heading: target ? "原日记" : "最近日志",
      records,
      retry: failed.stale ? () => void explain(error, cancelled) : undefined,
    });
  }

  async function save(text: string, occurredOn: string) {
    const signal = life.current?.signal;
    if (!signal || signal.aborted) return;
    // The composer trims in JS; the store then trims Unicode whitespace too.
    const words = { text: text.trim().replace(/^\p{White_Space}+|\p{White_Space}+$/gu, ""), occurredOn };
    if (!target && first.current === undefined) first.current = words;
    setNote(undefined);
    let row: FamilyRecord;
    try {
      row = target
        ? await updateRecord(target.id, { ...words, version: target.version })
        : await addRecord(babyId, { kind: "journal", ...words, photos: [], requestKey: key });
      if (!canShowWords(row) || !Array.isArray(row.photos)) throw new Error();
    } catch (error) {
      await explain(error, signal);
      return;
    }
    if (signal.aborted) return;
    if (
      row.babyId !== babyId ||
      row.kind !== "journal" ||
      row.authorId !== (target?.authorId ?? authorId) ||
      (target && row.id !== target.id) ||
      !Number.isSafeInteger(row.version) ||
      row.version < 1 ||
      row.photos.length
    ) {
      setNote({ text: "返回的不是这份纯文字日记，草稿已保留。" });
      return;
    }
    if (sameWords(row, words) && (!target || row.version > target.version)) return row;
    // Offer an ordinary, version-pinned edit only for the baseline we know.
    // A later read may show newer words; it never changes the version we edit.
    const canEdit = !target && row.version === 1 && first.current && sameWords(row, first.current);
    if (canEdit) setOriginal(row);
    setNote({
      text: canEdit
        ? "上次保存的是下面这条日记。确认更新才会把它改成草稿中的文字和日期。"
        : row.version > (target?.version ?? 1)
          ? "原日记已更新。草稿仍在这里，不会自动覆盖新版本。"
          : "保存答复中的内容或版本与这次提交不符，草稿已保留。",
      heading: "原日记",
      records: [row],
    });
  }

  function sentWithPhotos() {
    first.current = null;
    setNote(undefined);
  }

  const feedback = note && (
    <>
      <p className={styles.fcProblem} role="alert">
        {note.text}{" "}
        {note.retry && (
          <button type="button" className={styles.fcLink} onClick={note.retry} disabled={reading}>
            {rereadLabel}
          </button>
        )}
      </p>
      {note.records && (
        <section aria-label={note.heading} className={styles.fcJournalRead}>
          <strong>{note.heading}</strong>
          {note.records.length === 0 && <p className={styles.fcNote}>这一页没有日志。</p>}
          {note.records.map((row) => (
            <div key={row.id}>
              <time className={styles.fcNote} dateTime={row.occurredOn}>
                {longDate(row.occurredOn)}
              </time>
              <p className={styles.fcCaption}>{row.text || "（无文字）"}</p>
            </div>
          ))}
        </section>
      )}
    </>
  );
  return { save, original, feedback, reading, sentWithPhotos };
}
