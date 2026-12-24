// How far 生成中's bar is, from what the server reports and the time since.
// Pure: screens/cut/useGenerationProgress.ts ticks it.
export type Report = {
  actual?: number;
  uploading?: boolean;
  seconds?: number;
  halted: boolean;
  slow: boolean;
};
type Progress = Report & {
  percent: number;
  // Wall time and width when the current estimate arrived.
  at: number;
  from: number;
  left?: number;
};

export function advance(previous: Progress | undefined, report: Report, now: number): Progress {
  const { actual, seconds, halted, slow, uploading } = report;
  const last = previous?.percent ?? 0;
  if (halted || slow || !seconds || actual !== undefined || uploading) {
    const measured = Math.min(uploading ? 100 : 99, actual ?? 0);
    const percent = halted && previous ? last : Math.max(last, measured);
    const at = previous && !previous.halted && !previous.slow && previous.seconds === seconds ? previous.at : now;
    const left = halted || slow || seconds === undefined ? undefined : Math.max(0, seconds - (now - at) / 1000);
    return { ...report, percent, from: percent, at, left };
  }
  // An estimate can shorten or lengthen, but it can never take back
  // progress already shown. Do not restart a stale estimate every poll.
  const reuse =
    previous && !previous.halted && !previous.slow && previous.actual === undefined && previous.seconds === seconds;
  const at = reuse ? previous.at : now;
  const from = reuse ? previous.from : last;
  const elapsed = Math.max(0, now - at) / 1000;
  const left = Math.max(0, seconds - elapsed);
  const percent = Math.max(last, Math.min(99, from + ((100 - from) * elapsed) / seconds));
  return { ...report, percent, at, from, left };
}
