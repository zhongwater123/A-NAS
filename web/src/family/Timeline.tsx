import { Flag, RotateCcw, Syringe } from "lucide-react";
import { motion } from "motion/react";
import { type RefObject, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";

import { watchSession } from "../api/client";
import { relativeTime } from "../lib/time";
import { Modal } from "../ui/modal";
import {
  addComment,
  deleteComment,
  deleteRecord,
  type FamilyBaby,
  type FamilyGrowth,
  type FamilyKind,
  type FamilyRecord,
  familyError,
  listTrash,
  restoreRecord,
} from "./api";
import type { Draft } from "./Composer";
import { canDelete, useFamily } from "./context";
import { commentBegun, commentDraft, textDraft, useTextDraft } from "./drafts";
import styles from "./family.module.css";
import { assess, bandShort, decimal, kindLabels, monthLabel, monthRange, sealText, shortDate, verbs } from "./format";
import { ItemMenu, MemberFace, MonthTitle, Mosaic, scrollerOf, scrollWithin, useMemberName } from "./parts";
import { QuickJournal } from "./QuickJournal";
import { ReactionPicker, Reactions, useReact } from "./Reactions";
import { Scrubber } from "./Scrubber";
import { useTimelineRead } from "./useTimelineRead";
import { Voice } from "./Voice";

// Timeline is the channel's 时间线: every record by the day it happened,
// grouped by the baby's month of life, the content first. A journal line
// at the top writes today's entry; a month ruler beside it jumps through
// the baby's life; a record just saved is scrolled to and marked.
export function Timeline({
  baby,
  version,
  growth,
  fresh,
  onChanged,
  onAdded,
  onEdit,
  onRecord,
  onAccess,
}: {
  baby: FamilyBaby;
  version: number;
  growth?: FamilyGrowth | null;
  // fresh is the record just saved, if any.
  fresh?: string;
  onChanged: () => void;
  onAdded: (record: FamilyRecord) => void;
  onEdit: (draft: Draft) => void;
  onRecord: (kind: FamilyKind) => void;
  onAccess: (allowed: boolean) => void;
}) {
  const family = useFamily();
  const read = useTimelineRead(family.userId, baby.id, version);
  const { records } = read;
  const reportAccess = useEffectEvent((allowed: boolean) => onAccess(allowed));
  const readable = records !== undefined && !read.stale && !read.error;
  useLayoutEffect(() => {
    // The editor lives beside the timeline, so a denied timeline must also
    // retire that view. A failed refresh that is not a denial leaves it alone.
    if (read.denied || readable) reportAccess(!read.denied);
  }, [read.denied, readable]);
  const [trashOpen, setTrashOpen] = useState(false);
  const body = useRef<HTMLDivElement>(null);
  // wanted is a month a jump is still reading older pages for.
  const wanted = useRef<{ month: number; smooth: boolean } | undefined>(undefined);

  const remove = async (record: FamilyRecord) => {
    const sameSession = watchSession();
    try {
      await deleteRecord(record.id);
      if (!sameSession()) return;
      read.amend(record.id, () => undefined, "deleted");
      family.toast({
        text: `已删除这条${kindLabels[record.kind]}`,
        action: {
          label: "撤销",
          run: () => {
            if (sameSession()) {
              void restoreRecord(record.id).then(
                () => {
                  if (sameSession()) onChanged();
                },
                (caught: unknown) => {
                  if (sameSession()) family.toast({ text: familyError(caught), tone: "error" });
                },
              );
            }
          },
        },
      });
      onChanged();
    } catch (caught) {
      if (sameSession()) family.toast({ text: familyError(caught), tone: "error" });
    }
  };

  const months = useMemo(() => {
    const groups: Array<{ month: number; records: FamilyRecord[] }> = [];
    for (const record of records ?? []) {
      const month = record.age?.totalMonths ?? -1;
      const last = groups.at(-1);
      if (last && last.month === month) last.records.push(record);
      else groups.push({ month, records: [record] });
    }
    return groups;
  }, [records]);
  const filled = useMemo(() => new Set(months.map((group) => group.month)), [months]);

  // jump scrolls to a month, or the nearest older one with records,
  // reading older pages until it has arrived.
  const jump = (month: number, smooth: boolean) => {
    const sections = [...(body.current?.querySelectorAll<HTMLElement>("[data-month]") ?? [])];
    const target = sections.find((section) => Number(section.dataset.month) <= month);
    if (target) {
      wanted.current = undefined;
      scrollWithin(target, smooth);
    } else if (read.hasOlder || read.stale) {
      wanted.current = { month, smooth };
      // After a failure more reads nothing: choosing a month asks again.
      if (read.error) read.retry();
      else read.more();
    } else if (sections.length > 0) {
      scrollWithin(sections[sections.length - 1], smooth);
    }
  };
  const resume = useEffectEvent(() => {
    const jumpTo = wanted.current;
    if (!jumpTo) return;
    // A failed read ends the jump; a later retry must not move the view.
    if (read.error && !read.busy) wanted.current = undefined;
    if (read.blocked) return;
    wanted.current = undefined;
    jump(jumpTo.month, jumpTo.smooth);
  });
  useEffect(() => {
    resume();
  }, [months, read.blocked, read.busy]);

  if (!records) {
    if (!read.error) return <span className="loader" aria-label="正在读取时间线" />;
    return <ReadProblem message={read.error} busy={read.busy} onRetry={read.denied ? undefined : read.retry} />;
  }
  const quick = (
    <QuickJournal
      baby={baby}
      onAdded={(record) => {
        if (!read.sameSession()) return;
        onAdded(record);
        family.toast({ text: "日志已保存", tone: "done" });
      }}
      onMore={(text, saved) => onEdit({ kind: "journal", text, saved })}
    />
  );
  const now = baby.age.totalMonths;
  return (
    <div className={styles.fcTimeline}>
      <div className={styles.fcTimelineBody} ref={body}>
        {quick}
        {read.error && !read.olderError ? (
          <ReadProblem
            message={`时间线未能更新，显示的是上次读取的记录。${read.error}`}
            busy={read.busy}
            onRetry={read.retry}
          />
        ) : read.stale ? (
          <p className={styles.fcNote} role="status">
            正在更新时间线，显示的是上次读取的记录。
          </p>
        ) : null}
        {records.length === 0 && !read.stale && !read.error && !read.hasOlder && (
          <div className={styles.fcBlank}>
            <h2>还没有记录</h2>
            <button type="button" className={styles.fcPrimary} onClick={() => onRecord("photos")}>
              上传照片视频
            </button>
          </div>
        )}
        {months.map((group) => (
          <section
            key={`${group.month}-${group.records[0].id}`}
            className={styles.fcMonth}
            aria-label={monthLabel(group.month)}
            data-month={group.month}
          >
            <header className={styles.fcMonthHead}>
              <h2>
                <MonthTitle month={group.month} />
              </h2>
              {group.month >= 0 && <DayRange days={monthRange(baby.birthDate, group.month)} />}
            </header>
            <div className={styles.fcEntries}>
              {group.records.map((record) => (
                <Entry
                  key={record.id}
                  record={record}
                  growth={growth}
                  fresh={record.id === fresh}
                  onChanged={read.amend}
                  onEdit={() => onEdit({ kind: record.kind, record })}
                  onDelete={() => void remove(record)}
                />
              ))}
            </div>
          </section>
        ))}
        {(records.length > 0 || read.hasOlder) && (
          <footer className={styles.fcTimelineEnd}>
            {read.olderError ? (
              <ReadProblem message={`更早的记录未能读取。${read.error}`} older busy={read.busy} onRetry={read.retry} />
            ) : read.hasOlder ? (
              <button type="button" className={styles.fcSecondary} onClick={read.more} disabled={read.blocked}>
                {read.busy ? "正在读取…" : "更早的记录"}
              </button>
            ) : null}
            <button type="button" className={styles.fcLink} onClick={() => setTrashOpen(true)}>
              最近删除
            </button>
          </footer>
        )}
      </div>
      {records.length > 0 && now >= 2 && <TimelineRuler now={now} filled={filled} body={body} onJump={jump} />}
      {trashOpen && <TrashDialog baby={baby} onClose={() => setTrashOpen(false)} onRestored={onChanged} />}
    </div>
  );
}

// Viewport updates belong to the ruler, not the mounted journal entries.
function TimelineRuler({
  now,
  filled,
  body,
  onJump,
}: {
  now: number;
  filled: Set<number>;
  body: RefObject<HTMLDivElement | null>;
  onJump: (month: number, smooth: boolean) => void;
}) {
  const [active, setActive] = useState<number>();
  // The ruler follows the month at the top of the view.
  useEffect(() => {
    const container = scrollerOf(body.current);
    if (!container) return;
    let frame = 0;
    const update = () => {
      frame = 0;
      const top = container.getBoundingClientRect().top + 48;
      for (const section of body.current?.querySelectorAll<HTMLElement>("[data-month]") ?? []) {
        if (section.getBoundingClientRect().bottom > top) {
          setActive(Number(section.dataset.month));
          return;
        }
      }
    };
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    update();
    container.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      container.removeEventListener("scroll", onScroll);
      cancelAnimationFrame(frame);
    };
  }, [body, filled]);

  return <Scrubber now={now} filled={filled} active={active} onJump={onJump} />;
}

function ReadProblem({
  message,
  busy,
  older,
  onRetry,
}: {
  message: string;
  busy: boolean;
  older?: boolean;
  onRetry?: () => void;
}) {
  return (
    <div className={styles.fcTimelineRead}>
      <p className={styles.fcProblem} role="alert">
        {message}
      </p>
      {onRetry && (
        <button type="button" className={styles.fcSecondary} onClick={onRetry} disabled={busy}>
          {older ? "重新读取更早的记录" : "重新读取时间线"}
        </button>
      )}
    </div>
  );
}

type AmendRecord = (id: string, patch: (record: FamilyRecord) => FamilyRecord, stage: "preview" | "settled") => void;

// DayRange says a month's first and last day, wrapping between them.
function DayRange({ days: [start, end] }: { days: [string, string] }) {
  return (
    <small>
      <span>{start} —</span> <span>{end}</span>
    </small>
  );
}

// Entry is one record in the timeline: who and when in a quiet line, then
// what they recorded, the reactions, and the comments folded into one line.
// It rises into place as it scrolls into view; one just saved is scrolled
// to and marked for a moment.
function Entry({
  record,
  growth,
  fresh,
  onChanged,
  onEdit,
  onDelete,
}: {
  record: FamilyRecord;
  growth?: FamilyGrowth | null;
  fresh: boolean;
  onChanged: AmendRecord;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const family = useFamily();
  const nameOf = useMemberName();
  // A comment begun before the timeline was left is there to go on with.
  const [talking, setTalking] = useState(() => commentBegun(family.drafts, record.id));
  const element = useRef<HTMLElement>(null);
  const reactTo = useReact(record, (reactions, settled) =>
    onChanged(record.id, (current) => ({ ...current, reactions }), settled ? "settled" : "preview"),
  );
  const author = nameOf(record.authorId, record.authorName);
  const items = [
    ...(record.authorId === family.userId ? [{ label: "编辑", run: onEdit }] : []),
    ...(canDelete(family, record.authorId) ? [{ label: "删除", danger: true, run: onDelete }] : []),
  ];
  const photos = record.photos.filter((photo) => photo.role === "album");
  const verb =
    record.kind === "photos"
      ? `添加了 ${photos.length} ${photos.every((photo) => photo.video) ? "段视频" : "张照片"}`
      : verbs[record.kind];

  useEffect(() => {
    if (fresh && element.current) scrollWithin(element.current, true, 0.3);
  }, [fresh]);

  return (
    <motion.article
      ref={element}
      className={`${styles.fcEntry} ${fresh ? styles.fresh : ""}`}
      initial={{ opacity: 0, y: 16 }}
      whileInView={{ opacity: 1, y: 0 }}
      viewport={{ once: true, margin: "0px 0px -24px 0px" }}
      transition={{ duration: 0.45, ease: [0.2, 0.8, 0.2, 1] }}
    >
      <div className={styles.fcBy}>
        <MemberFace accountId={record.authorId} username={record.authorName} className={styles.fcFaceTiny} />
        <b>{author.role || author.name}</b>
        <span className={styles.fcByWhat}>
          <span>{verb}</span>
          <span className={styles.fcDot}>·</span>
          <span>{shortDate(record.occurredOn)}</span>
        </span>
        <span className={styles.fcByActions}>
          <ReactionPicker onReact={(name) => void reactTo(name)} />
          <button type="button" className={styles.fcByAction} onClick={() => setTalking(true)}>
            留言
          </button>
          <ItemMenu label="更多操作" items={items} />
        </span>
      </div>
      <Body record={record} growth={growth} />
      <Reactions record={record} onReact={(name) => void reactTo(name)} />
      <Comments record={record} open={talking} onOpen={() => setTalking(true)} onChanged={onChanged} />
    </motion.article>
  );
}

function Body({ record, growth }: { record: FamilyRecord; growth?: FamilyGrowth | null }) {
  const album = record.photos.filter((photo) => photo.role === "album");
  switch (record.kind) {
    case "journal":
      return (
        <>
          <blockquote className={styles.fcQuote}>{record.text}</blockquote>
          <Mosaic photos={album} scope={record.id} />
        </>
      );
    case "photos":
      return (
        <>
          <Mosaic photos={album} scope={record.id} />
          {record.text && <p className={styles.fcCaption}>{record.text}</p>}
        </>
      );
    case "recording":
      return <Voice record={record} />;
    case "measurement":
      return <Facts record={record} growth={growth} />;
    case "vaccine":
      return <VaccineLine record={record} />;
    case "milestone":
      return (
        <>
          <div className={styles.fcMilestoneLine}>
            <span className={styles.fcSeal} aria-hidden="true">
              {record.milestone?.autoKey ? sealText(record.milestone.title) : <Flag size={16} strokeWidth={1.6} />}
            </span>
            <div>
              <h3>{record.milestone?.title}</h3>
              {record.text && <p>{record.text}</p>}
            </div>
          </div>
          <Mosaic photos={album} scope={record.id} />
        </>
      );
  }
}

function Facts({ record, growth }: { record: FamilyRecord; growth?: FamilyGrowth | null }) {
  const m = record.measurement ?? {};
  const months = record.age ? record.age.totalMonths + record.age.days / 30.44 : undefined;
  const band = (curve: keyof FamilyGrowth["curves"], value?: number) => {
    if (!growth || value === undefined || months === undefined) return undefined;
    const placed = assess(growth.curves[curve], growth.percentiles, months, value);
    return placed && bandShort(placed);
  };
  const cells = [
    {
      label: months !== undefined && months >= 24 ? "身高" : "身长",
      value: m.heightCm,
      unit: "cm",
      digits: 1,
      band: band("height", m.heightCm),
    },
    { label: "体重", value: m.weightKg, unit: "kg", digits: 2, band: band("weight", m.weightKg) },
    { label: "头围", value: m.headCm, unit: "cm", digits: 1, band: band("head", m.headCm) },
  ].filter((cell) => cell.value !== undefined);
  return (
    <>
      <div className={styles.fcFacts}>
        {cells.map((cell) => (
          <div key={cell.label}>
            <span>{cell.label}</span>
            <strong>
              {decimal(cell.value!, cell.digits)}
              <small>{cell.unit}</small>
            </strong>
            {cell.band && <em>{cell.band}</em>}
          </div>
        ))}
      </div>
      {record.text && <p className={styles.fcCaption}>{record.text}</p>}
    </>
  );
}

function VaccineLine({ record }: { record: FamilyRecord }) {
  const { catalog } = useFamily();
  const dose = record.vaccine!;
  const name = dose.name || catalog.vaccines.vaccines.find((vaccine) => vaccine.code === dose.code)?.name || dose.code;
  const certificates = record.photos.filter((photo) => photo.role === "certificate");
  return (
    <>
      <div className={styles.fcVaccineLine}>
        <span className={styles.fcSealSmall} aria-hidden="true">
          <Syringe size={14} strokeWidth={1.6} />
        </span>
        <div>
          <strong>
            {name} 第 {dose.dose} 剂
          </strong>
          {(dose.clinic || dose.batch) && (
            <small>{[dose.clinic, dose.batch && `批号 ${dose.batch}`].filter(Boolean).join(" · ")}</small>
          )}
        </div>
      </div>
      {record.text && <p className={styles.fcCaption}>{record.text}</p>}
      <Mosaic photos={certificates} scope={record.id} limit={3} />
    </>
  );
}

// Comments shows the latest two comments in one line, or nothing when there
// are none; opened, it lists all of them and a field to add one.
function Comments({
  record,
  open,
  onOpen,
  onChanged,
}: {
  record: FamilyRecord;
  open: boolean;
  onOpen: () => void;
  onChanged: AmendRecord;
}) {
  const family = useFamily();
  const nameOf = useMemberName();
  const [draft, setDraft] = useTextDraft(commentDraft(record.id));
  const { text } = draft;
  const [begun] = useState(Boolean(text));
  const [busy, setBusy] = useState(false);
  const send = async () => {
    const value = text.trim();
    if (!value || busy) return;
    setBusy(true);
    try {
      const comment = await addComment(record.id, value, draft.key);
      onChanged(
        record.id,
        (current) =>
          current.comments.some((item) => item.id === comment.id)
            ? current
            : { ...current, comments: [...current.comments, comment] },
        "settled",
      );
      setDraft((current) => (current === draft ? textDraft() : current));
    } catch (caught) {
      family.toast({ text: familyError(caught), tone: "error" });
    }
    setBusy(false);
  };
  const remove = async (commentId: string) => {
    try {
      await deleteComment(commentId);
      onChanged(
        record.id,
        (current) => ({ ...current, comments: current.comments.filter((comment) => comment.id !== commentId) }),
        "settled",
      );
    } catch (caught) {
      family.toast({ text: familyError(caught), tone: "error" });
    }
  };
  if (!open) {
    if (record.comments.length === 0) return null;
    return (
      <button type="button" className={styles.fcTalk} onClick={onOpen}>
        {record.comments.slice(-2).map((comment) => (
          <span key={comment.id}>
            <b>{nameOf(comment.authorId, comment.authorName).name}</b> {comment.text}
          </span>
        ))}
        {record.comments.length > 2 && <span className={styles.fcTalkMore}>共 {record.comments.length} 条</span>}
      </button>
    );
  }
  return (
    <motion.div
      className={styles.fcThread}
      initial={{ opacity: 0, height: 0 }}
      animate={{ opacity: 1, height: "auto" }}
      transition={{ duration: 0.25, ease: [0.2, 0.8, 0.2, 1] }}
    >
      {record.comments.map((comment) => {
        const who = nameOf(comment.authorId, comment.authorName);
        return (
          <div key={comment.id} className={styles.fcComment}>
            <MemberFace accountId={comment.authorId} username={comment.authorName} className={styles.fcFaceTiny} />
            <p>
              <b>{who.name}</b>
              {comment.text}
              <small>{relativeTime(comment.createdAt)}</small>
            </p>
            <ItemMenu
              label="留言操作"
              items={
                canDelete(family, comment.authorId)
                  ? [{ label: "删除留言", danger: true, run: () => void remove(comment.id) }]
                  : []
              }
            />
          </div>
        );
      })}
      <form
        className={styles.fcCommentForm}
        onSubmit={(event) => {
          event.preventDefault();
          void send();
        }}
      >
        <input
          className={styles.fcCommentInput}
          placeholder="写一句留言"
          maxLength={1000}
          value={text}
          onChange={(event) => setDraft(() => textDraft(event.target.value))}
          aria-label="留言"
          // oxlint-disable-next-line jsx-a11y/no-autofocus -- the field opens because the member chose to comment, unless it only came back with the timeline
          autoFocus={!begun}
        />
        <button type="submit" className={styles.fcSecondary} disabled={busy || !text.trim()}>
          发送
        </button>
      </form>
    </motion.div>
  );
}

function TrashDialog({ baby, onClose, onRestored }: { baby: FamilyBaby; onClose: () => void; onRestored: () => void }) {
  const family = useFamily();
  const { toast } = family;
  const [records, setRecords] = useState<FamilyRecord[]>();
  const nameOf = useMemberName();
  useEffect(() => {
    let live = true;
    listTrash(baby.id).then(
      (items) => {
        if (live) setRecords(items);
      },
      (caught: unknown) => {
        if (live) toast({ text: familyError(caught), tone: "error" });
      },
    );
    return () => {
      live = false;
    };
  }, [baby.id, toast]);
  const restore = async (record: FamilyRecord) => {
    try {
      await restoreRecord(record.id);
      setRecords((current) => current?.filter((item) => item.id !== record.id));
      onRestored();
    } catch (caught) {
      toast({ text: familyError(caught), tone: "error" });
    }
  };
  return (
    <Modal title="最近删除" container={family.container} onClose={onClose}>
      <p className={styles.fcNote}>
        删除的记录保留 15 天，之后永久删除。
        {family.overview.me.guardian ? "家长可以恢复任何人的记录。" : "你可以恢复自己添加的记录。"}
      </p>
      {records === undefined && <span className="loader small" aria-label="正在读取" />}
      {records?.length === 0 && <p className={styles.fcNote}>没有最近删除的记录。</p>}
      <ul className={styles.fcRows}>
        {records?.map((record) => (
          <li key={record.id}>
            <span className={styles.fcRowMain}>
              {kindLabels[record.kind]}：{record.text || record.milestone?.title || shortDate(record.occurredOn)}
              <small>
                {nameOf(record.authorId, record.authorName).name} · 删除于{" "}
                {record.deletedAt ? relativeTime(record.deletedAt) : ""}
              </small>
            </span>
            <button type="button" className={styles.fcSecondary} onClick={() => void restore(record)}>
              <RotateCcw size={13} /> 恢复
            </button>
          </li>
        ))}
      </ul>
    </Modal>
  );
}
