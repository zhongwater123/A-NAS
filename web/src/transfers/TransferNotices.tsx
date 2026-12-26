import {
  ArrowDown,
  ArrowDownUp,
  ArrowUp,
  CircleAlert,
  CircleCheck,
  CopyPlus,
  HardDrive,
  LogIn,
  Replace,
  RotateCcw,
  SkipForward,
  WifiOff,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { formatRate } from "../lib/bytes";
import { claimOf, useClaims } from "./announcedElsewhere";
import {
  holdText,
  type ItemStatus,
  isActive,
  isCurrent,
  locationParts,
  statusText,
  transferItems,
  transferTotals,
} from "./model";
import notices from "./notices.module.css";
import { type Hold, type LocalUpload, transferStore, unfinishedPhases, unknownOutcome, useTransfers } from "./store";

// listOrder puts what moves first in the indicator's list.
const listOrder: ItemStatus[] = [
  "running",
  "canceling",
  "conflict",
  "waiting",
  "failed",
  "pending",
  "queued",
  "paused",
  "interrupted",
];
const listed = 6;

// TransferIndicator sits in the status bar while anything moves, so the
// transfer center is one click away. It names the file being sent and how
// many are left; hovering lists the first tasks.
export function TransferIndicator({ onOpen }: { onOpen: () => void }) {
  const snapshot = useTransfers();
  const items = useMemo(() => transferItems(snapshot), [snapshot]);
  const totals = useMemo(() => transferTotals(items, snapshot.rates), [items, snapshot.rates]);
  const current = useMemo(
    () =>
      items.filter(isCurrent).sort((left, right) => listOrder.indexOf(left.status) - listOrder.indexOf(right.status)),
    [items],
  );
  if (!current.length) return null;
  const percent = Math.round(totals.progress * 100);
  const attention = totals.attention > 0 || snapshot.holds.length > 0;
  const lead = current[0];
  const left = current.filter((item) => isActive(item.status)).length;
  const others = current.length - 1;
  const speed = totals.uploadSpeed + totals.downloadSpeed;
  const label = `传输中心：${lead.direction === "upload" ? "正在上传" : "正在下载"} ${lead.name}${others ? ` 等 ${current.length} 个任务` : ""}，${attention ? "有任务需要处理" : `已完成 ${percent}%`}`;
  const Direction = lead.direction === "upload" ? ArrowUp : ArrowDown;
  return (
    <div className={notices.statusTransfersWrap}>
      <button
        type="button"
        className={`${notices.statusTransfers} ${attention ? notices.attention : ""}`}
        aria-label={label}
        onClick={onOpen}
      >
        <span className={notices.statusTransfersRing} aria-hidden="true">
          <svg viewBox="0 0 36 36">
            <circle className={notices.track} cx="18" cy="18" r="15" />
            <circle
              className={notices.value}
              cx="18"
              cy="18"
              r="15"
              pathLength={100}
              strokeDasharray={`${percent} 100`}
            />
          </svg>
          <ArrowDownUp />
        </span>
        <span className={notices.statusTransfersCopy} aria-hidden="true">
          <strong>
            <Direction />
            {lead.name}
          </strong>
          <small>
            {attention
              ? `${totals.attention || snapshot.holds.length} 个需处理`
              : left > 1
                ? `还剩 ${left} 个 · ${percent}%`
                : `${percent}%`}
          </small>
        </span>
      </button>
      <div className={notices.statusTransfersPop} aria-hidden="true" data-glass="">
        <header>
          <strong>{current.length} 个任务</strong>
          {speed > 0 && <span>{formatRate(speed)}</span>}
        </header>
        <ul>
          {current.slice(0, listed).map((item) => {
            const share = item.total ? Math.min(100, Math.round((item.transferred / item.total) * 100)) : 0;
            return (
              <li key={item.id} className={notices[item.status]}>
                <span className={notices.name}>
                  {item.direction === "upload" ? <ArrowUp /> : <ArrowDown />}
                  {item.name}
                </span>
                <span className={notices.state}>
                  {item.status === "running" ? `${share}%` : statusText[item.status]}
                </span>
                <span className={notices.bar}>
                  <i style={{ width: `${share}%` }} />
                </span>
              </li>
            );
          })}
        </ul>
        <footer>{current.length > listed ? `还有 ${current.length - listed} 个，` : ""}点击打开传输中心</footer>
      </div>
    </div>
  );
}

const holdIcons: Record<Hold, typeof WifiOff> = {
  offline: WifiOff,
  session: LogIn,
  volume: HardDrive,
  space: HardDrive,
};

// TransferToasts raise what needs a decision while the transfer center is
// not on screen, and say when a batch finished.
export function TransferToasts({ hidden, onOpen }: { hidden: boolean; onOpen: () => void }) {
  const snapshot = useTransfers();
  const claims = useClaims();
  const uploadsByBatch = useMemo(() => {
    const grouped = new Map<string, LocalUpload[]>();
    for (const upload of snapshot.uploads) {
      const members = grouped.get(upload.batch);
      if (members) members.push(upload);
      else grouped.set(upload.batch, [upload]);
    }
    return grouped;
  }, [snapshot.uploads]);
  const [finished, setFinished] = useState<
    Array<{ batch: string; done: number; failed: number; unknown: number; place: string }>
  >([]);
  const [dismissed, setDismissed] = useState<Hold[]>([]);

  // Each batch that ends is announced once.
  const [announced, setAnnounced] = useState<ReadonlySet<string>>(() => new Set());
  const [checked, setChecked] = useState<{ batches: unknown; uploads: unknown; claims: number }>();
  if (checked?.batches !== snapshot.batches || checked.uploads !== snapshot.uploads || checked.claims !== claims) {
    setChecked({ batches: snapshot.batches, uploads: snapshot.uploads, claims });
    const ended = new Set<string>();
    const fresh: typeof finished = [];
    for (const batch of snapshot.batches) {
      const uploads = uploadsByBatch.get(batch.id) ?? [];
      if (!uploads.length || announced.has(batch.id)) continue;
      if (uploads.some((upload) => unfinishedPhases.includes(upload.phase))) continue;
      const done = uploads.filter((upload) => upload.phase === "completed").length;
      const unknown = uploads.filter(unknownOutcome).length;
      const failed = uploads.filter((upload) => upload.phase === "failed").length - unknown;
      // The window that sent them tells where they were saved, or it hands
      // the batch back as it closes; a failure is told here all the same.
      const claim = failed || unknown ? undefined : claimOf(batch.id);
      if (claim === "waiting") continue;
      ended.add(batch.id);
      if (claim === "told") continue;
      if (done + failed + unknown)
        fresh.push({
          batch: batch.id,
          done,
          failed,
          unknown,
          place: batch.target.label ?? locationParts(batch.target).join(" › "),
        });
    }
    if (ended.size) setAnnounced(new Set([...announced, ...ended]));
    if (fresh.length) setFinished((current) => [...current, ...fresh]);
  }

  // A hold that cleared may be raised again later.
  const [holdsBefore, setHoldsBefore] = useState(snapshot.holds);
  if (holdsBefore !== snapshot.holds) {
    setHoldsBefore(snapshot.holds);
    setDismissed((current) => current.filter((item) => snapshot.holds.includes(item)));
  }

  useEffect(() => {
    if (!finished.length) return;
    const timer = setTimeout(() => setFinished((current) => current.slice(1)), 6000);
    return () => clearTimeout(timer);
  }, [finished]);

  const conflicts = snapshot.batches
    .map((batch) => ({
      batch,
      names: (uploadsByBatch.get(batch.id) ?? [])
        .filter((upload) => upload.phase === "conflict")
        .map((upload) => upload.name),
    }))
    .filter((entry) => entry.names.length > 0);
  const hold = snapshot.holds.find((item) => !dismissed.includes(item));
  if (hidden || (!conflicts.length && !hold && !finished.length)) return null;

  return (
    <div className={notices.tcToasts} aria-live="polite">
      {conflicts.slice(0, 1).map(({ batch, names }) => (
        <section
          key={batch.id}
          className={`${notices.tcToast} ${notices.warning}`}
          role="alertdialog"
          aria-label="同名文件"
        >
          <CircleAlert className={notices.tcToastIcon} />
          <div className={notices.tcToastCopy}>
            <strong>{names.length} 个文件已存在</strong>
            <span>
              {batch.target.label ?? locationParts(batch.target).join(" › ")} 中已有 {names.slice(0, 2).join("、")}
              {names.length > 2 ? " 等文件" : ""}。这一批的同名文件都按你的选择处理。
            </span>
            <div className={notices.tcToastActions}>
              <button
                type="button"
                className={notices.tcButton}
                onClick={() => transferStore.resolveConflicts(batch.id, "skip", true)}
              >
                <SkipForward />
                跳过
              </button>
              <button
                type="button"
                className={notices.tcButton}
                onClick={() => transferStore.resolveConflicts(batch.id, "rename", true)}
              >
                <CopyPlus />
                保留两者
              </button>
              <button
                type="button"
                className={`${notices.tcButton} ${notices.warning}`}
                onClick={() => transferStore.resolveConflicts(batch.id, "replace", true)}
              >
                <Replace />
                替换
              </button>
            </div>
          </div>
        </section>
      ))}
      {hold &&
        (() => {
          const Icon = holdIcons[hold];
          return (
            <section
              className={`${notices.tcToast} ${hold === "space" || hold === "volume" ? `${notices.danger}` : `${notices.warning}`}`}
              role="status"
            >
              <Icon className={notices.tcToastIcon} />
              <div className={notices.tcToastCopy}>
                <strong>{holdText[hold].title}</strong>
                <span>{holdText[hold].detail}</span>
                <div className={notices.tcToastActions}>
                  {hold !== "session" && (
                    <button type="button" className={notices.tcButton} onClick={() => transferStore.release(hold)}>
                      <RotateCcw />
                      {hold === "space" ? "继续上传" : "立即重试"}
                    </button>
                  )}
                  <button type="button" className={notices.tcButton} onClick={onOpen}>
                    查看传输
                  </button>
                </div>
              </div>
              <button
                type="button"
                className={notices.tcToastClose}
                aria-label="关闭提示"
                onClick={() => setDismissed([...dismissed, hold])}
              >
                <X />
              </button>
            </section>
          );
        })()}
      {finished.slice(0, 1).map((entry) => (
        <section
          key={entry.batch}
          className={`${notices.tcToast} ${entry.failed || entry.unknown ? `${notices.danger}` : notices.success}`}
          role="status"
        >
          {entry.failed || entry.unknown ? (
            <CircleAlert className={notices.tcToastIcon} />
          ) : (
            <CircleCheck className={notices.tcToastIcon} />
          )}
          <div className={notices.tcToastCopy}>
            <strong>
              {entry.unknown
                ? `${entry.unknown} 个文件的上传结果未确认`
                : entry.failed
                  ? `${entry.failed} 个文件未能上传`
                  : `已上传 ${entry.done} 个文件`}
            </strong>
            <span>
              {entry.unknown
                ? `已上传 ${entry.done} 个，失败 ${entry.failed} 个。请核对目标文件夹。`
                : entry.failed
                  ? `另有 ${entry.done} 个已上传到 ${entry.place}。`
                  : `保存在 ${entry.place}。`}
            </span>
            <div className={notices.tcToastActions}>
              <button type="button" className={notices.tcButton} onClick={onOpen}>
                查看传输
              </button>
            </div>
          </div>
          <button
            type="button"
            className={notices.tcToastClose}
            aria-label="关闭提示"
            onClick={() => setFinished((current) => current.filter((item) => item.batch !== entry.batch))}
          >
            <X />
          </button>
        </section>
      ))}
    </div>
  );
}
