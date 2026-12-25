import {
  ArrowRight,
  CalendarClock,
  Camera,
  CircleCheck,
  FileSearch,
  HardDrive,
  History,
  ShieldAlert,
} from "lucide-react";

import type { Space, Volume } from "../api.generated";
import { BackupCenterIcon } from "../desktop/AppIconArtwork";
import { spaceLabel } from "../lib/spaces";
import { layoutLabel, layouts } from "../settings/layouts";
import { Notice } from "../ui/workspace";
import workspaceStyles from "../ui/workspace.module.css";
import type { Snapshot } from "./api";
import { protectionReadState, type SpaceData, SpaceReadRetry, useBackup } from "./BackupCenter";
import styles from "./backup.module.css";
import {
  describeSchedule,
  formatCount,
  formatDateTime,
  formatDay,
  formatRelative,
  formatShortDay,
  formatUntil,
  runErrorText,
  spaceAudience,
} from "./format";
import { SpaceIcon } from "./parts";

type Tone = "ok" | "attention" | "danger" | "idle";

interface SpaceState {
  space: Space;
  data: SpaceData;
  tone: Tone;
}

function stateOf(space: Space, data: SpaceData = {}): SpaceState {
  const schedule = data.scheduleError ? undefined : data.schedule;
  let tone: Tone = "idle";
  if (data.offline || (schedule?.enabled && schedule.lastRun?.status === "failed")) tone = "danger";
  // A schedule protects nothing before its first snapshot.
  else if (schedule?.enabled) tone = data.snapshots?.length === 0 ? "idle" : "ok";
  else if (data.snapshots?.length) tone = "attention";
  if (protectionReadState(data) === "unconfirmed" && tone !== "danger") tone = "attention";
  return { space, data, tone };
}

const kicker: Record<Tone, string> = { ok: "防误删已开启", attention: "部分开启", danger: "需要处理", idle: "未开启" };

// firstSnapshotText says when the schedules take the first snapshot of names,
// or of every space without names: 共享空间明天 03:00 拍第一份快照.
function firstSnapshotText(names: string, nextRunAt: string | undefined): string {
  if (!nextRunAt) return `${names}等待第一份快照`;
  // 12 分钟后, 明天 03:00, 即将开始: a figure next to Chinese text gets a space.
  const when = formatUntil(nextRunAt).replace(/^\d/, " $&").replace(/\d$/, "$& ");
  return `${names}${when}拍第一份快照`.trimStart();
}

// The server emits UTC RFC3339Nano timestamps. A whole second ends in Z,
// which sorts after a fractional second in the same second. Compare seconds
// first and right-pad the fractional digits to retain nanosecond precision.
function compareInstant(a: string, b: string): number {
  if (a === b) return 0;
  const aSecond = a.slice(0, 19);
  const bSecond = b.slice(0, 19);
  if (aSecond !== bSecond) return aSecond < bSecond ? -1 : 1;
  const aFraction = a.slice(20, -1).padEnd(9, "0");
  const bFraction = b.slice(20, -1).padEnd(9, "0");
  return aFraction < bFraction ? -1 : aFraction > bFraction ? 1 : 0;
}

export function OverviewPage() {
  const { spaces, data, navigate, canManage, createSnapshot } = useBackup();
  const states = spaces.map((space) => stateOf(space, data[space.id]));
  const reads = states.map((state) => protectionReadState(state.data));
  const loading = reads.includes("reading");
  const unconfirmed = reads.includes("unconfirmed");
  const offline = reads.includes("offline");
  const incomplete = loading || unconfirmed || offline;
  const scheduled = states.filter((state) => state.data.schedule?.enabled);
  const unscheduled = states.filter((state) => state.data.schedule && !state.data.schedule.enabled);
  // Only the spaces this person can set up are worth a button.
  const manageable = unscheduled.filter((state) => state.data.schedule?.canManage);
  const troubled = states.filter((state) => state.tone === "danger");
  // Scheduled spaces that have no snapshot yet: nothing can be found there.
  const waiting = scheduled.filter((state) => state.data.snapshots?.length === 0);
  // Totals, earliest/latest dates and coverage describe all spaces, not
  // the subset that happened to answer.
  const all = incomplete
    ? []
    : states.flatMap((state) => state.data.snapshots ?? []).sort((a, b) => compareInstant(b.createdAt, a.createdAt));
  const latest = all[0];
  const oldest = all.at(-1);
  const upcoming = incomplete
    ? undefined
    : scheduled
        .map((state) => ({ state, at: state.data.schedule?.nextRunAt }))
        .filter((item): item is { state: SpaceState; at: string } => Boolean(item.at))
        .sort((a, b) => compareInstant(a.at, b.at))[0];
  const plans = new Set(scheduled.map((state) => describeSchedule(state.data.schedule!)));

  let tone: Tone;
  let label = "";
  let headline: string;
  let detail: string;
  if (loading) {
    tone = "idle";
    headline = "";
    detail = "";
  } else if (offline) {
    tone = "danger";
    headline = "数据卷当前不可用";
    detail = "快照暂时无法读取。数据卷恢复后，错过的定时快照会自动补拍一份。";
  } else if (unconfirmed) {
    tone = "attention";
    headline = "无法确认保护状态";
    detail = "部分空间的快照或定时设置读取失败。可以在对应的空间重试。";
  } else if (troubled.length) {
    tone = "danger";
    headline = "最近一次定时快照没有成功";
    detail = `${troubled.map((state) => spaceLabel(state.space)).join("、")}的定时快照失败：${runErrorText(troubled[0].data.schedule!)}。15 分钟后会自动重试。`;
  } else if (waiting.length > 0 && scheduled.length === states.length) {
    const some = waiting.length < states.length;
    const names = some ? waiting.map((state) => spaceLabel(state.space)).join("、") : "";
    const next = waiting.flatMap((state) => state.data.schedule?.nextRunAt ?? []).sort(compareInstant)[0];
    tone = some ? "attention" : "idle";
    label = some ? "部分空间还没有快照" : "还没有快照";
    headline = firstSnapshotText(names, next);
    detail = `第一份快照拍好之前，${some ? "那里" : ""}误删、改坏的文件不能从快照找回。`;
  } else if (scheduled.length > 0 && scheduled.length === states.length) {
    tone = "ok";
    headline = "误删、改坏的文件都能找回";
    const who = states.length > 1 ? "每个空间" : spaceLabel(states[0].space);
    detail = `${who}${plans.size === 1 ? `${[...plans][0]} 自动拍一份快照` : "都会按计划自动拍快照"}，只保留最近的一部分，不用操心清理。`;
  } else if (scheduled.length) {
    tone = "attention";
    headline = `${unscheduled.map((state) => spaceLabel(state.space)).join("、")}还没有开启定时快照`;
    detail = manageable.length
      ? "开启后，那里误删、改坏的文件也能从快照里找回。"
      : "共享空间的定时快照由管理员设置，可以请管理员开启。";
  } else {
    tone = "idle";
    headline = "还没有开启定时快照";
    detail = all.length
      ? "目前只有手动快照。开启定时快照后，每天自动留一份，误删的文件也能找回最近的版本。"
      : "快照会定时冻结空间里的全部文件，之后误删、改坏的文件都能从中找回。";
  }
  const needsSchedule = !incomplete && manageable.length > 0 && !troubled.length;
  const firstToTake =
    incomplete || needsSchedule || troubled.length ? undefined : waiting.find((state) => canManage(state.space));

  return (
    <div className={styles.bkPage}>
      <header className={styles.bkPageHead}>
        <div>
          <h2>概览</h2>
          <p>快照让你在误删、误改之后找回文件。</p>
        </div>
      </header>

      <section className={`${styles.bkHero} ${styles[tone] ?? ""}`} aria-label="保护状态" aria-busy={loading}>
        <ProtectionRing states={loading ? [] : states} />
        <div className={styles.bkHeroCopy}>
          <span className={`${styles.bkHeroKicker} ${styles[tone] ?? ""}`}>
            {loading ? "正在检查…" : unconfirmed && !offline ? "未确认" : label || kicker[tone]}
          </span>
          {loading ? (
            <div className={styles.bkSkeleton} aria-hidden="true">
              <i className={`${styles.wide} ${workspaceStyles.wide}`} />
              <i />
            </div>
          ) : (
            <>
              <h3>{headline}</h3>
              <p>{detail}</p>
            </>
          )}
          <dl className={styles.bkHeroFacts}>
            <div>
              <dt>最近一次快照</dt>
              <dd>
                {latest ? (
                  <>
                    {formatDateTime(latest.createdAt)}
                    <small>
                      {spaceLabel(spaces.find((space) => space.id === latest.spaceId) ?? { kind: "private" })}
                    </small>
                  </>
                ) : incomplete ? (
                  "—"
                ) : (
                  "暂无"
                )}
              </dd>
            </div>
            <div>
              <dt>下次定时快照</dt>
              <dd>
                {upcoming ? (
                  <>
                    {formatUntil(upcoming.at)}
                    <small>{spaceLabel(upcoming.state.space)}</small>
                  </>
                ) : incomplete ? (
                  "—"
                ) : (
                  "未安排"
                )}
              </dd>
            </div>
            <div>
              <dt>最早可回到</dt>
              <dd>
                {oldest ? (
                  <>
                    {formatDay(oldest.createdAt)}
                    <small>共 {formatCount(all.length)} 份快照</small>
                  </>
                ) : incomplete ? (
                  "—"
                ) : (
                  "暂无"
                )}
              </dd>
            </div>
          </dl>
          <div className={styles.bkHeroActions}>
            {needsSchedule ? (
              <>
                <button
                  type="button"
                  className={workspaceStyles.bkPrimary}
                  onClick={() => navigate("schedules", { spaceId: manageable[0].space.id })}
                >
                  <CalendarClock />
                  开启定时快照
                </button>
                <button type="button" className={workspaceStyles.bkSecondary} onClick={() => navigate("find")}>
                  <FileSearch />
                  找回文件
                </button>
              </>
            ) : firstToTake ? (
              <>
                <button
                  type="button"
                  className={workspaceStyles.bkPrimary}
                  onClick={() => createSnapshot(firstToTake.space)}
                >
                  <Camera />
                  立即创建快照
                </button>
                <button type="button" className={workspaceStyles.bkSecondary} onClick={() => navigate("find")}>
                  <FileSearch />
                  找回文件
                </button>
              </>
            ) : (
              <>
                <button type="button" className={workspaceStyles.bkPrimary} onClick={() => navigate("find")}>
                  <FileSearch />
                  找回文件
                </button>
                <button type="button" className={workspaceStyles.bkSecondary} onClick={() => navigate("snapshots")}>
                  <History />
                  按时间浏览
                </button>
              </>
            )}
          </div>
        </div>
      </section>

      <Coverage
        protectedNow={all.length > 0 && states.every((state) => state.data.snapshots?.length)}
        partly={incomplete || all.length > 0}
      />

      <div className={styles.bkSpaceGrid}>
        {states.map((state) => (
          <SpaceCard key={state.space.id} state={state} />
        ))}
      </div>
    </div>
  );
}

// Coverage says plainly what snapshots guard against and what they do not,
// next to the status rather than at the bottom of the page, so "protected"
// is never read as "backed up".
function Coverage({ protectedNow, partly }: { protectedNow: boolean; partly: boolean }) {
  const { navigate, volume, openStorage } = useBackup();
  const disk = diskCoverage(volume);
  const tone = disk.safe ? styles.ok : disk.badge ? styles.risk : styles.off;
  return (
    <section className={styles.bkCoverage} aria-label="能防范什么">
      <div className={`${styles.bkCoverageItem} ${protectedNow ? styles.ok : styles.off}`}>
        <span className={styles.bkCoverageIcon}>{protectedNow ? <CircleCheck /> : <Camera />}</span>
        <div>
          <strong>误删、误改{protectedNow && <em className={styles.ok}>已防护</em>}</strong>
          <p>
            {protectedNow
              ? "删掉的到“找回文件”恢复；改坏的文档，在文件管理中右键它，选“历史版本”换回。"
              : partly
                ? "有快照的空间可以找回误删、改坏的文件。各空间的状态请看下方。"
                : "有了快照之后，就能找回误删、改坏的文件。"}
          </p>
        </div>
      </div>
      <div className={`${styles.bkCoverageItem} ${tone}`} role="note" aria-label="快照不是备份">
        <span className={styles.bkCoverageIcon}>
          <HardDrive />
          {!disk.safe && disk.badge && <ShieldAlert />}
        </span>
        <div>
          <strong>
            {disk.safe ? "一块硬盘损坏" : "硬盘损坏"}
            {disk.badge && <em className={disk.safe ? styles.ok : undefined}>{disk.badge}</em>}
          </strong>
          <p>{disk.text}</p>
        </div>
        {disk.replace && openStorage ? (
          <button type="button" className={`${styles.bkLink} ${workspaceStyles.bkLink}`} onClick={openStorage}>
            更换硬盘
            <ArrowRight />
          </button>
        ) : (
          <button
            type="button"
            className={`${styles.bkLink} ${workspaceStyles.bkLink}`}
            onClick={() => navigate("external")}
          >
            了解
            <ArrowRight />
          </button>
        )}
      </div>
    </section>
  );
}

interface DiskCoverage {
  safe: boolean;
  badge?: string;
  text: string;
  // replace: putting in a disk restores the protection.
  replace?: boolean;
}

// diskCoverage says what a failed disk takes, from the data volume's layout
// and health (ADR 0025). A mirror keeps two copies per file, which can
// be on different pairs of disks. Snapshots share the volume's fate.
export function diskCoverage(volume?: Volume | null): DiskCoverage {
  if (!volume) return { safe: false, text: "快照和文件保存在同一个数据卷上，数据卷损坏时会一起丢失。" };
  const label = layoutLabel(volume.layout);
  if (volume.layout !== "mirror") {
    const { loss } = layouts[volume.layout] ?? layouts.single;
    return { safe: false, badge: "尚未防护", text: `数据卷为${label}，${loss}，快照也一起丢失。` };
  }
  const missing = volume.missingDisks?.length ?? 0;
  if (volume.state === "degraded" || missing) {
    const badge = missing > 1 ? `缺少 ${missing} 块硬盘` : "缺少一块硬盘";
    const replace = volume.state === "degraded";
    return {
      safe: false,
      badge,
      replace,
      text: replace
        ? `镜像${badge}，部分文件可能只剩一份，再坏一块硬盘可能丢失文件。`
        : `镜像${badge}，无法确认文件是否还有两份。请接回硬盘并检查数据卷状态。`,
    };
  }
  if (volume.restoring) {
    return { safe: false, badge: "正在恢复冗余", text: "缺盘期间写入的文件正在复制到另一块硬盘，完成前它们只有一份。" };
  }
  if (volume.conversion) {
    return { safe: false, badge: "正在转为镜像", text: "转换完成前，部分文件只有一份。" };
  }
  // A mirror not in use, such as one a shutdown took offline during a
  // conversion, has not shown that every file has its second copy.
  if (volume.state !== "available") {
    const states: Partial<Record<Volume["state"], string>> = {
      creating: "正在创建",
      read_only: "变为只读",
    };
    const now = states[volume.state] ?? "不可用";
    return { safe: false, badge: "无法确认", text: `数据卷${now}，恢复正常后才能确认每个文件是否有两份。` };
  }
  return {
    safe: true,
    badge: "已防护",
    text:
      volume.diskIds.length > 2
        ? "数据卷为镜像，坏一块硬盘，文件不丢。多块硬盘损坏时，文件和快照都可能丢失。"
        : `数据卷为${label}，${layouts.mirror.loss}。两块硬盘都坏时，快照会和文件一起丢失。`,
  };
}

// ProtectionRing draws one arc per space around the backup center's mark,
// coloured by how that space is protected.
function ProtectionRing({ states }: { states: SpaceState[] }) {
  const radius = 46;
  const circumference = 2 * Math.PI * radius;
  const gap = states.length > 1 ? 10 : 0;
  const segment = states.length ? circumference / states.length : circumference;
  return (
    <div className={styles.bkRing} aria-hidden="true">
      <svg viewBox="0 0 120 120">
        <circle cx="60" cy="60" r={radius} className={styles.bkRingTrack} />
        {states.map((state, index) => (
          <circle
            key={state.space.id}
            cx="60"
            cy="60"
            r={radius}
            className={`${styles.bkRingArc} ${styles[state.tone] ?? ""}`}
            strokeDasharray={`${Math.max(segment - gap, 1)} ${circumference}`}
            strokeDashoffset={-(index * segment) - gap / 2}
            transform="rotate(-90 60 60)"
          />
        ))}
      </svg>
      <span className={styles.bkRingMark}>
        <BackupCenterIcon />
      </span>
    </div>
  );
}

function SpaceCard({ state }: { state: SpaceState }) {
  const { navigate, canManage, createSnapshot } = useBackup();
  const { space, data, tone } = state;
  const schedule = data.scheduleError ? undefined : data.schedule;
  const snapshots = data.snapshots;
  const latest = snapshots?.[0];
  const oldest = snapshots?.at(-1);
  const manage = canManage(space);
  return (
    <section className={`${styles.bkCard} ${styles.bkSpaceCard} ${styles[tone] ?? ""}`} aria-label={spaceLabel(space)}>
      <header>
        <SpaceIcon space={space} />
        <div className={styles.bkSpaceTitle}>
          <strong>{spaceLabel(space)}</strong>
          <small>{spaceAudience(space)}</small>
        </div>
        <span className={`${styles.bkPill} ${styles[tone] ?? ""}`}>
          {data.offline
            ? "数据卷离线"
            : data.scheduleError
              ? "定时设置未确认"
              : !schedule
                ? "正在读取…"
                : !schedule.enabled
                  ? "未开启定时快照"
                  : schedule.lastRun?.status === "failed"
                    ? `定时失败 · ${runErrorText(schedule)}`
                    : `定时 · ${describeSchedule(schedule)}`}
        </span>
      </header>
      {data.scheduleError && <Notice tone="danger">无法读取定时快照设置。{data.scheduleError}</Notice>}
      {data.error ? (
        <Notice tone={data.offline ? "warning" : "danger"}>
          {data.offline ? "数据卷不可用，暂时无法读取快照。" : `无法读取快照。${data.error}`}
        </Notice>
      ) : snapshots ? (
        <>
          <dl className={styles.bkSpaceStats}>
            <div>
              <dt>最近一次</dt>
              <dd>{latest ? formatRelative(latest.createdAt) : "—"}</dd>
            </div>
            <div>
              <dt>最早可回到</dt>
              <dd>{oldest ? formatShortDay(oldest.createdAt) : "—"}</dd>
            </div>
            <div>
              <dt>下次定时</dt>
              <dd>{schedule?.nextRunAt ? formatUntil(schedule.nextRunAt) : "—"}</dd>
            </div>
          </dl>
          <ActivityStrip snapshots={snapshots} />
        </>
      ) : null}
      <footer>
        {(data.error || data.scheduleError) && <SpaceReadRetry space={space} />}
        {manage && schedule && !schedule.enabled && !data.offline ? (
          <button
            type="button"
            className={`${workspaceStyles.bkPrimary} ${styles.small} ${workspaceStyles.small}`}
            onClick={() => navigate("schedules", { spaceId: space.id })}
          >
            <CalendarClock />
            开启定时快照
          </button>
        ) : null}
        <button
          type="button"
          className={`${workspaceStyles.bkSecondary} ${styles.small} ${workspaceStyles.small}`}
          disabled={!snapshots?.length}
          onClick={() => navigate("snapshots", { spaceId: space.id })}
        >
          <History />
          浏览快照
        </button>
        {manage ? (
          <button
            type="button"
            className={`${workspaceStyles.bkSecondary} ${styles.small} ${workspaceStyles.small}`}
            disabled={data.offline}
            onClick={() => createSnapshot(space)}
          >
            <Camera />
            立即创建快照
          </button>
        ) : (
          <span className={styles.bkMutedLine}>共享空间的快照由管理员创建</span>
        )}
      </footer>
    </section>
  );
}

const stripDays = 14;

// ActivityStrip shows how many snapshots each of the last two weeks holds.
function ActivityStrip({ snapshots }: { snapshots: Snapshot[] }) {
  const today = new Date();
  const days = Array.from({ length: stripDays }, (_, index) => {
    const day = new Date(today.getFullYear(), today.getMonth(), today.getDate() - (stripDays - 1 - index));
    const next = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1);
    return { day, start: day.getTime(), end: next.getTime(), count: 0 };
  });
  // Each snapshot belongs to at most one of these local calendar days.
  // Compare actual midnight boundaries rather than assuming every day is 24 hours.
  for (const snapshot of snapshots) {
    const at = new Date(snapshot.createdAt).getTime();
    const bucket = days.find((day) => at >= day.start && at < day.end);
    if (bucket) bucket.count++;
  }
  const peak = Math.max(1, ...days.map((item) => item.count));
  return (
    <div className={styles.bkStrip}>
      <div
        className={styles.bkStripBars}
        role="img"
        aria-label={`最近 ${stripDays} 天有 ${days.filter((item) => item.count).length} 天拍了快照`}
      >
        {days.map((item) => (
          <span
            key={item.day.toISOString()}
            title={`${formatDay(item.day)}：${item.count ? `${item.count} 份快照` : "没有快照"}`}
            className={item.count ? styles.filled : ""}
            style={{ height: `${item.count ? 30 + (70 * item.count) / peak : 18}%` }}
          />
        ))}
      </div>
      <div className={styles.bkStripAxis}>
        <span>{stripDays} 天前</span>
        <span>共 {formatCount(snapshots.length)} 份快照</span>
        <span>今天</span>
      </div>
    </div>
  );
}
