import { CalendarClock, CircleAlert, CircleCheck, Clock3, Info, SlidersHorizontal } from "lucide-react";
import { Fragment, useRef, useState } from "react";

import { watchSession } from "../api/client";
import type { Space } from "../api.generated";
import { spaceLabel } from "../lib/spaces";
import { Notice, Spinner } from "../ui/workspace";
import workspaceStyles from "../ui/workspace.module.css";
import {
  type Frequency,
  maxKeep,
  messageOf,
  type Retention,
  type RetentionTiers,
  type ScheduleSettings,
  type SnapshotSchedule,
  saveSchedule,
  scheduleSaveUnconfirmed,
  statedReason,
} from "./api";
import { SpaceReadRetry, useBackup } from "./BackupCenter";
import styles from "./backup.module.css";
import {
  describeRetention,
  describeSchedule,
  formatDateTime,
  formatUntil,
  noTiers,
  runErrorText,
  spaceAudience,
  suggestedTiers,
  type Tier,
  tierLabel,
  tierOrder,
  tiersFor,
  tierTotal,
  weekdayShort,
} from "./format";
import { SpaceIcon, Stepper, Switch } from "./parts";

const frequencies: { value: Frequency; label: string }[] = [
  { value: "hourly", label: "每小时" },
  { value: "daily", label: "每天" },
  { value: "weekly", label: "每周" },
];
// What a schedule keeps by default: a day of hours, two weeks of days, two months of weeks.
const suggestedKeep: Record<Frequency, number> = { hourly: 24, daily: 14, weekly: 8 };
const retentions: { value: Retention; label: string }[] = [
  { value: "count", label: "固定份数" },
  { value: "tiered", label: "智能保留" },
];
// Monday first, as calendars in China are.
const weekOrder = [1, 2, 3, 4, 5, 6, 0];
const hours = Array.from({ length: 24 }, (_, hour) => String(hour).padStart(2, "0"));
const fiveMinutes = Array.from({ length: 12 }, (_, step) => String(step * 5).padStart(2, "0"));

const settingsOf = (schedule: SnapshotSchedule): ScheduleSettings => ({
  enabled: schedule.enabled,
  frequency: schedule.frequency,
  time: schedule.time,
  weekday: schedule.weekday,
  keep: schedule.keep,
  retention: schedule.retention ?? "count",
  tiers: schedule.retention === "tiered" ? schedule.tiers : suggestedTiers(schedule.frequency),
});
// saved is what the server stores: tiers only under tiered retention. The
// draft keeps its tiers while count is chosen, so switching back loses nothing.
const saved = (settings: ScheduleSettings): ScheduleSettings =>
  settings.retention === "tiered" ? settings : { ...settings, tiers: noTiers };
const sameTiers = (a: RetentionTiers, b: RetentionTiers) =>
  a.hourly === b.hourly && a.daily === b.daily && a.weekly === b.weekly && a.monthly === b.monthly;
const sameSettings = (left: ScheduleSettings, right: ScheduleSettings) => {
  const [a, b] = [saved(left), saved(right)];
  return (
    a.enabled === b.enabled &&
    a.frequency === b.frequency &&
    a.time === b.time &&
    a.weekday === b.weekday &&
    a.keep === b.keep &&
    a.retention === b.retention &&
    sameTiers(a.tiers, b.tiers)
  );
};

type NumberField = "keep" | Tier;
type NumberEdits = Partial<Record<NumberField, string>>;

type Plan = Pick<ScheduleSettings, "frequency" | "retention" | "keep" | "tiers">;

// Plans name the common choices by what they let people do, so nobody has to
// work out frequencies and retention first. Each keeps the time already set.
const plans: { id: string; title: string; every: string; reach: string; tag?: string; plan: Plan }[] = [
  {
    id: "standard",
    title: "标准",
    tag: "默认",
    every: "每天一份",
    reach: "可回到两周内任一天",
    plan: { frequency: "daily", retention: "count", keep: suggestedKeep.daily, tiers: suggestedTiers("daily") },
  },
  {
    id: "long",
    title: "长期",
    every: "每天一份，越久越疏",
    reach: "最远可回到约一年前",
    plan: { frequency: "daily", retention: "tiered", keep: suggestedKeep.daily, tiers: suggestedTiers("daily") },
  },
  {
    id: "frequent",
    title: "频繁",
    every: "每小时一份，越久越疏",
    reach: "最远可回到约一年前",
    plan: { frequency: "hourly", retention: "tiered", keep: suggestedKeep.hourly, tiers: suggestedTiers("hourly") },
  },
];

// planOf names the plan a schedule follows, if any; the time does not matter.
function planOf(settings: ScheduleSettings): string | undefined {
  return plans.find(
    ({ plan }) =>
      plan.frequency === settings.frequency &&
      plan.retention === settings.retention &&
      (plan.retention === "count" ? plan.keep === settings.keep : sameTiers(plan.tiers, settings.tiers)),
  )?.id;
}

// tiersAfter carries tiers over to a new frequency: suggested ones follow the
// frequency; the person's own lose only the tiers finer than it.
function tiersAfter(tiers: RetentionTiers, from: Frequency, to: Frequency): RetentionTiers {
  if (sameTiers(tiers, suggestedTiers(from))) return suggestedTiers(to);
  const usable = tiersFor(to);
  const kept = { ...noTiers, ...Object.fromEntries(usable.map((tier) => [tier, tiers[tier]])) };
  return tierTotal(kept) ? kept : suggestedTiers(to);
}

export function SchedulesPage() {
  const { spaces, detailData } = useBackup();
  return (
    <div className={`${styles.bkPage} bk-schedules-page`}>
      <header className={styles.bkPageHead}>
        <div>
          <h2>定时快照</h2>
          <p>按计划自动拍摄快照，并自动清理较早的。选一个方案即可，之后随时可以改。</p>
        </div>
      </header>
      <div className={styles.bkScheduleList}>
        {spaces.map((space) => {
          const { schedule, scheduleError } = detailData[space.id] ?? {};
          return (
            <Fragment key={space.id}>
              {scheduleError && (
                <section className={`${styles.bkCard} ${styles.bkScheduleCard}`}>
                  <Notice tone="danger">
                    <span>
                      无法读取{spaceLabel(space)}的定时快照设置。{scheduleError}
                      {schedule && "下方仍显示上次读取的设置。"}
                    </span>
                  </Notice>
                  <SpaceReadRetry space={space} />
                </section>
              )}
              {schedule ? (
                <ScheduleCard space={space} schedule={schedule} />
              ) : !scheduleError ? (
                <section className={`${styles.bkCard} ${styles.bkScheduleCard} ${styles.loading}`}>
                  <Spinner small />
                  正在读取{spaceLabel(space)}的设置…
                </section>
              ) : null}
            </Fragment>
          );
        })}
      </div>
      <section className={`${styles.bkCard} ${styles.bkAbout}`} aria-label="关于定时快照">
        <h4>
          <Info />
          定时快照如何工作
        </h4>
        <ul>
          <li>时间按这台 A-NAS 的时区计算。设备关机时错过的时间点，开机后会补拍一次，而不是补拍每一次。</li>
          <li>
            每次成功拍摄后，自动删除不再需要的定时快照。“标准”只留最近 14
            份；“长期”和“频繁”使用智能保留：近期每天或每小时一份，往前每周、每月各留一份，用更少的快照回到更久以前。
          </li>
          <li>手动快照不会被自动删除；想长期保留某份定时快照，可以在快照列表中点“保留”。</li>
          <li>如果拍摄失败（例如数据卷离线），会在 15 分钟后重试，直到下一个时间点。</li>
        </ul>
      </section>
    </div>
  );
}

const cleanEditor = (stored: ScheduleSettings, readOnly: boolean) => ({
  draft: stored,
  basis: stored,
  reported: stored,
  readOnly,
  reviewed: false,
});

function ScheduleCard({ space, schedule }: { space: Space; schedule: SnapshotSchedule }) {
  const { setSchedule, checkSchedule, toast, data } = useBackup();
  const stored = settingsOf(schedule);
  const readOnly = !schedule.canManage;
  const [editor, setEditor] = useState(() => cleanEditor(stored, readOnly));
  // Keep incomplete number input visible without replacing the valid numeric
  // draft. A whole-settings PUT must never silently send that old number.
  const [numberEdits, setNumberEdits] = useState<NumberEdits>({});
  const invalidNumbers = Object.keys(numberEdits).length > 0;
  const [saving, setSaving] = useState(false);
  const writing = useRef(false);
  // Why the service said the save failed, or empty when it gave no reason.
  const [unconfirmed, setUnconfirmed] = useState<string>();
  // custom shows the full editor; a schedule outside the plans starts there.
  const [custom, setCustom] = useState(() => !planOf(stored));

  if (!sameSettings(editor.reported, stored) || editor.readOnly !== readOnly) {
    // A new report follows the clean editor, but not unsaved changes. Clear
    // any review before rendering a new pair, even if an older value returns.
    const wasClean = !invalidNumbers && sameSettings(editor.draft, editor.reported);
    const converged = sameSettings(editor.draft, stored);
    setEditor({
      reported: stored,
      readOnly,
      draft: wasClean ? stored : editor.draft,
      basis: wasClean || converged ? stored : editor.basis,
      reviewed: false,
    });
  }
  const draft = readOnly ? stored : editor.draft;
  const dirty = (!readOnly && invalidNumbers) || !sameSettings(draft, stored);
  const invalidRetention = draft.retention === "tiered" && tierTotal(draft.tiers) < 1;
  const conflict = dirty && !sameSettings(editor.basis, stored);
  const reviewing = conflict && editor.reviewed;
  const chosen = custom ? undefined : planOf(draft);

  const editDraft = (change: (draft: ScheduleSettings) => ScheduleSettings) =>
    setEditor((current) => {
      const draft = change(current.draft);
      return {
        ...current,
        draft,
        basis: sameSettings(draft, current.reported) ? current.reported : current.basis,
        reviewed: current.reviewed && sameSettings(draft, current.draft),
      };
    });
  const editNumber = (field: NumberField, text: string | undefined) => {
    setNumberEdits((current) => {
      if (current[field] === text) return current;
      const next = { ...current };
      if (text === undefined) delete next[field];
      else next[field] = text;
      return next;
    });
    if (numberEdits[field] !== text)
      setEditor((current) => (current.reviewed ? { ...current, reviewed: false } : current));
  };
  const update = (change: Partial<ScheduleSettings>) => {
    if (
      (change.frequency !== undefined && change.frequency !== draft.frequency) ||
      (change.retention !== undefined && change.retention !== draft.retention)
    )
      setNumberEdits({});
    editDraft((current) => {
      const next = { ...current, ...change };
      // A new frequency brings its usual retention unless the person chose one.
      if (change.frequency && change.frequency !== current.frequency) {
        if (current.keep === suggestedKeep[current.frequency]) next.keep = suggestedKeep[change.frequency];
        next.tiers = tiersAfter(current.tiers, current.frequency, change.frequency);
      }
      return next;
    });
  };
  const busy = readOnly || saving;
  const [hour, minute] = draft.time.split(":");
  const minutes = fiveMinutes.includes(minute) ? fiveMinutes : [...fiveMinutes, minute].sort();

  const save = async () => {
    if (writing.current || invalidNumbers || invalidRetention) return;
    writing.current = true;
    setSaving(true);
    const sameSession = watchSession();
    try {
      const next = await saveSchedule(space.id, saved(draft));
      if (!sameSession()) return;
      setSchedule(next);
      setEditor(cleanEditor(settingsOf(next), !next.canManage));
      setNumberEdits({});
      toast(
        next.enabled
          ? `${spaceLabel(space)}将${describeSchedule(next)}拍摄快照`
          : `已关闭${spaceLabel(space)}的定时快照`,
      );
    } catch (caught) {
      if (!sameSession()) return;
      if (scheduleSaveUnconfirmed(caught)) setUnconfirmed(statedReason(caught));
      else toast(messageOf(caught), "error");
    } finally {
      writing.current = false;
      setSaving(false);
    }
  };

  const reread = async () => {
    if (writing.current) return;
    writing.current = true;
    setSaving(true);
    const sameSession = watchSession();
    try {
      if ((await checkSchedule(space.id)) && sameSession()) setUnconfirmed(undefined);
    } catch (caught) {
      if (sameSession()) toast(messageOf(caught), "error");
    } finally {
      writing.current = false;
      setSaving(false);
    }
  };

  return (
    <section
      className={`${styles.bkCard} ${styles.bkScheduleCard}${draft.enabled ? ` ${styles.on}` : ""}`}
      aria-label={`${spaceLabel(space)}的定时快照`}
    >
      <header>
        <SpaceIcon space={space} />
        <div className={styles.bkSpaceTitle}>
          <strong>{spaceLabel(space)}</strong>
          <small>{spaceAudience(space)}</small>
        </div>
        <Switch
          checked={draft.enabled}
          disabled={busy}
          label={`开启${spaceLabel(space)}的定时快照`}
          onChange={(enabled) => update({ enabled })}
        />
      </header>

      {draft.enabled && readOnly ? (
        <div className={styles.bkScheduleSummary}>
          <p>
            <strong>{describeSchedule(draft)}</strong> 自动拍一份 · {describeRetention(draft)}
          </p>
          <RetentionStrip settings={draft} />
        </div>
      ) : draft.enabled ? (
        <div className={styles.bkScheduleForm}>
          <div className={styles.bkPlans} role="radiogroup" aria-label="保护方案">
            {plans.map((item) => (
              <button
                key={item.id}
                type="button"
                role="radio"
                aria-checked={chosen === item.id}
                className={`${styles.bkPlan}${chosen === item.id ? ` ${styles.active} ${workspaceStyles.active}` : ""}`}
                disabled={busy}
                onClick={() => {
                  setCustom(false);
                  setNumberEdits({});
                  editDraft((current) => ({ ...current, ...item.plan }));
                }}
              >
                <span className={styles.bkPlanRadio} aria-hidden="true" />
                <strong>
                  {item.title}
                  {item.tag && <em>{item.tag}</em>}
                </strong>
                <small>{item.every}</small>
                <small className={styles.reach}>{item.reach}</small>
              </button>
            ))}
            <button
              type="button"
              role="radio"
              aria-checked={!chosen}
              className={`${styles.bkPlan}${chosen ? "" : ` ${styles.active} ${workspaceStyles.active}`}`}
              disabled={busy}
              onClick={() => setCustom(true)}
            >
              <span className={styles.bkPlanRadio} aria-hidden="true" />
              <strong>
                <SlidersHorizontal />
                自定义
              </strong>
              <small>自己设定拍摄频率</small>
              <small className={styles.reach}>和保留方式</small>
            </button>
          </div>
          {!chosen && (
            <div className={styles.bkRow}>
              <span className={styles.bkRowLabel}>频率</span>
              <div
                className={`${styles.bkSegmented} ${workspaceStyles.bkSegmented} ${styles.small} ${workspaceStyles.small}`}
                role="radiogroup"
                aria-label="频率"
              >
                {frequencies.map((item) => (
                  <button
                    key={item.value}
                    type="button"
                    role="radio"
                    aria-checked={draft.frequency === item.value}
                    className={draft.frequency === item.value ? `${styles.active} ${workspaceStyles.active}` : ""}
                    disabled={busy}
                    onClick={() => update({ frequency: item.value })}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>
          )}
          {draft.frequency === "weekly" && (
            <div className={styles.bkRow}>
              <span className={styles.bkRowLabel}>星期</span>
              <div className={styles.bkWeekdays} role="radiogroup" aria-label="星期">
                {weekOrder.map((day) => (
                  <button
                    key={day}
                    type="button"
                    role="radio"
                    aria-checked={draft.weekday === day}
                    aria-label={`周${weekdayShort[day]}`}
                    className={draft.weekday === day ? `${styles.active} ${workspaceStyles.active}` : ""}
                    disabled={busy}
                    onClick={() => update({ weekday: day })}
                  >
                    {weekdayShort[day]}
                  </button>
                ))}
              </div>
            </div>
          )}
          <div className={styles.bkRow}>
            <span className={styles.bkRowLabel}>时间</span>
            <div className={styles.bkTime}>
              {draft.frequency === "hourly" ? (
                <>
                  每小时的第
                  <select
                    aria-label="分钟"
                    value={minute}
                    disabled={busy}
                    onChange={(event) => update({ time: `${hour}:${event.target.value}` })}
                  >
                    {minutes.map((value) => (
                      <option key={value} value={value}>
                        {value}
                      </option>
                    ))}
                  </select>
                  分
                </>
              ) : (
                <>
                  <select
                    aria-label="小时"
                    value={hour}
                    disabled={busy}
                    onChange={(event) => update({ time: `${event.target.value}:${minute}` })}
                  >
                    {hours.map((value) => (
                      <option key={value} value={value}>
                        {value}
                      </option>
                    ))}
                  </select>
                  <span className={styles.bkTimeColon}>:</span>
                  <select
                    aria-label="分钟"
                    value={minute}
                    disabled={busy}
                    onChange={(event) => update({ time: `${hour}:${event.target.value}` })}
                  >
                    {minutes.map((value) => (
                      <option key={value} value={value}>
                        {value}
                      </option>
                    ))}
                  </select>
                </>
              )}
            </div>
          </div>
          <div className={`${styles.bkRow} ${styles.top}`}>
            <span className={styles.bkRowLabel}>{chosen ? "可回到" : "保留"}</span>
            <div className={styles.bkRetention}>
              {!chosen && (
                <>
                  <div
                    className={`${styles.bkSegmented} ${workspaceStyles.bkSegmented} ${styles.small} ${workspaceStyles.small}`}
                    role="radiogroup"
                    aria-label="保留方式"
                  >
                    {retentions.map((item) => (
                      <button
                        key={item.value}
                        type="button"
                        role="radio"
                        aria-checked={draft.retention === item.value}
                        className={draft.retention === item.value ? `${styles.active} ${workspaceStyles.active}` : ""}
                        disabled={busy}
                        onClick={() => update({ retention: item.value })}
                      >
                        {item.label}
                      </button>
                    ))}
                  </div>
                  {draft.retention === "count" ? (
                    <div className={styles.bkKeep}>
                      <Stepper
                        value={draft.keep}
                        min={1}
                        max={maxKeep}
                        label="保留份数"
                        disabled={busy}
                        onChange={(keep) => update({ keep })}
                        invalidText={numberEdits.keep}
                        onInvalidText={(text) => editNumber("keep", text)}
                      />
                      <span>份定时快照</span>
                    </div>
                  ) : (
                    <TierEditor
                      frequency={draft.frequency}
                      tiers={draft.tiers}
                      disabled={busy}
                      onChange={(tiers) => update({ tiers })}
                      numberEdits={numberEdits}
                      onInvalidText={editNumber}
                    />
                  )}
                </>
              )}
              <RetentionStrip settings={draft} />
              <small className={styles.bkRetentionNote}>{describeRetention(draft)}</small>
            </div>
          </div>
        </div>
      ) : (
        <p className={styles.bkScheduleOff}>
          {readOnly
            ? "管理员尚未为共享空间开启定时快照；开启后你可以浏览和恢复其中的文件。"
            : "开启后每天自动拍一份快照，误删、改坏的文件都能找回。"}
        </p>
      )}

      <ScheduleStatus schedule={schedule} offline={Boolean(data[space.id]?.offline)} />

      {readOnly && draft.enabled && (
        <p className={styles.bkReadonlyNote}>共享空间的定时快照由管理员设置，你可以浏览和恢复其中的文件。</p>
      )}
      {unconfirmed !== undefined && (
        <Notice>
          <span>
            无法确认保存结果，草稿仍在。{unconfirmed && `${unconfirmed}。`}先读取设备当前设置，再决定是否保存。
          </span>
          <button type="button" disabled={saving} onClick={() => void reread()}>
            读取设备设置
          </button>
        </Notice>
      )}
      {!readOnly && (invalidNumbers || invalidRetention) && (
        <Notice tone="warning">
          {invalidNumbers ? "请输入范围内的整数，修正后才能保存。" : "智能保留至少要保留一份定时快照。"}
          {!draft.enabled && "请重新开启定时快照以修改保留设置，或还原草稿后关闭。"}
        </Notice>
      )}
      {conflict && (
        <Notice>
          <span>设备上的设置已更新，草稿仍在。请先核对差异，或放弃草稿。</span>
        </Notice>
      )}
      {reviewing && <ScheduleReview stored={stored} draft={draft} />}
      {dirty && !readOnly && (
        <footer className={styles.bkSaveBar}>
          <span>
            {draft.enabled
              ? `将${describeSchedule(draft)} 自动拍一份，${describeRetention(draft)}`
              : "将关闭定时快照，已有快照会保留"}
          </span>
          <button
            type="button"
            className={`${workspaceStyles.bkSecondary} ${styles.small} ${workspaceStyles.small}`}
            disabled={saving}
            onClick={() => {
              setEditor(cleanEditor(stored, readOnly));
              setNumberEdits({});
              setCustom(!planOf(stored));
            }}
          >
            {conflict ? "放弃草稿" : "还原"}
          </button>
          {conflict && (
            <button
              type="button"
              className={`${reviewing ? workspaceStyles.bkSecondary : workspaceStyles.bkPrimary} ${styles.small} ${workspaceStyles.small}`}
              aria-expanded={reviewing}
              disabled={saving}
              onClick={() => setEditor((current) => ({ ...current, reviewed: !current.reviewed }))}
            >
              {reviewing ? "收起对照" : "核对设置"}
            </button>
          )}
          {(!conflict || reviewing) && (
            <button
              type="button"
              className={`${workspaceStyles.bkPrimary} ${styles.small} ${workspaceStyles.small}`}
              disabled={saving || unconfirmed !== undefined || invalidNumbers || invalidRetention}
              onClick={() => void save()}
            >
              {saving ? (
                <>
                  <Spinner small />
                  保存中…
                </>
              ) : conflict ? (
                "用草稿覆盖设置"
              ) : (
                "保存"
              )}
            </button>
          )}
        </footer>
      )}
    </section>
  );
}

// Compare the values a full PUT would replace, even if the current plan
// hides a saved time, weekday or count. Only show rows that differ.
function reviewValues(settings: ScheduleSettings): [string, string][] {
  const value = saved(settings);
  return [
    ["定时快照", value.enabled ? "开启" : "关闭"],
    ["频率", frequencies.find((item) => item.value === value.frequency)?.label ?? value.frequency],
    ["时间", value.time],
    ["星期", `周${weekdayShort[value.weekday]}`],
    ["保留方式", value.retention === "tiered" ? "智能保留" : "固定份数"],
    ["保留份数", `${value.keep} 份`],
    ...tierOrder.map((tier): [string, string] => [`${tierLabel[tier].every}保留`, `${value.tiers[tier]} 份`]),
  ];
}

function ScheduleReview({ stored, draft }: { stored: ScheduleSettings; draft: ScheduleSettings }) {
  const proposed = new Map(reviewValues(draft));
  return (
    <div className={styles.bkScheduleSummary}>
      <p>覆盖会把下列设备设置改成草稿中的值。</p>
      <table className={styles.bkScheduleReview} aria-label="定时快照设置对照">
        <thead>
          <tr>
            <th scope="col">项目</th>
            <th scope="col">设备最近读到的设置</th>
            <th scope="col">当前草稿</th>
          </tr>
        </thead>
        <tbody>
          {reviewValues(stored).map(([label, value]) =>
            value === proposed.get(label) ? null : (
              <tr key={label}>
                <th scope="row">{label}</th>
                <td>{value}</td>
                <td>{proposed.get(label)}</td>
              </tr>
            ),
          )}
        </tbody>
      </table>
    </div>
  );
}

function ScheduleStatus({ schedule, offline }: { schedule: SnapshotSchedule; offline: boolean }) {
  const run = schedule.lastRun;
  if (!schedule.enabled && !run) return null;
  return (
    <div className={styles.bkScheduleStatus}>
      {schedule.enabled && schedule.nextRunAt && (
        <span>
          <CalendarClock />
          下次：{formatUntil(schedule.nextRunAt)}
          {offline ? "（数据卷离线）" : ""}
        </span>
      )}
      {run &&
        (run.status === "succeeded" ? (
          <span className={styles.ok}>
            <CircleCheck />
            上次：{formatDateTime(run.at)} 成功
          </span>
        ) : (
          <span className={styles.failed}>
            <CircleAlert />
            上次：{formatDateTime(run.at)} 失败，{runErrorText(schedule)}
          </span>
        ))}
      {!schedule.enabled && (
        <span>
          <Clock3 />
          已关闭
        </span>
      )}
    </div>
  );
}

// TierEditor sets how many hours, days, weeks and months keep a snapshot;
// tiers finer than the frequency do not apply.
function TierEditor({
  frequency,
  tiers,
  disabled,
  onChange,
  numberEdits,
  onInvalidText,
}: {
  frequency: Frequency;
  tiers: RetentionTiers;
  disabled: boolean;
  onChange: (tiers: RetentionTiers) => void;
  numberEdits: NumberEdits;
  onInvalidText: (field: Tier, text: string | undefined) => void;
}) {
  const total = tierTotal(tiers);
  return (
    <div className={styles.bkTiers} role="group" aria-label="智能保留">
      {tiersFor(frequency).map((tier) => (
        <div key={tier} className={styles.bkTier}>
          <span className={styles.bkTierName}>{tierLabel[tier].every}一份</span>
          <Stepper
            value={tiers[tier]}
            min={0}
            max={Math.min(maxKeep, tiers[tier] + maxKeep - total)}
            disabled={disabled}
            label={`保留最近几${tierLabel[tier].span}`}
            onChange={(value) => onChange({ ...tiers, [tier]: value })}
            invalidText={numberEdits[tier]}
            onInvalidText={(text) => onInvalidText(tier, text)}
          />
          <span className={styles.bkTierSpan}>
            {tiers[tier] ? `最近 ${tiers[tier]} ${tierLabel[tier].span}` : "不保留"}
          </span>
        </div>
      ))}
    </div>
  );
}

// The strip's axis: equal parts for the last day, week, month and year, each
// linear inside, so a retention's thinning out shows at every distance.
const zones: { until: number; label: string }[] = [
  { until: 24, label: "1 天" },
  { until: 168, label: "1 周" },
  { until: 730, label: "1 个月" },
  { until: 8760, label: "1 年" },
];
const tierHours: Record<Tier, number> = { hourly: 1, daily: 24, weekly: 168, monthly: 730 };
const frequencyHours: Record<Frequency, number> = { hourly: 1, daily: 24, weekly: 168 };

// restorePoints estimates the ages, in hours, of the scheduled snapshots a
// retention keeps when the device runs without a break.
function restorePoints(settings: Pick<ScheduleSettings, "frequency" | "keep" | "retention" | "tiers">): number[] {
  const step = frequencyHours[settings.frequency];
  if (settings.retention !== "tiered") return Array.from({ length: settings.keep }, (_, index) => (index + 1) * step);
  const ages: number[] = [];
  let reached = 0;
  for (const tier of tiersFor(settings.frequency)) {
    const every = tierHours[tier];
    for (let index = 1; index <= settings.tiers[tier]; index++) {
      const age = index * every;
      if (age > reached) ages.push(age);
    }
    reached = Math.max(reached, settings.tiers[tier] * every);
  }
  return ages;
}

// RetentionStrip draws the restore points from a year ago, on the left, to
// now. The axis stays put while settings change, so the past a retention
// cannot reach shows as empty track.
function RetentionStrip({ settings }: { settings: ScheduleSettings }) {
  const ages = restorePoints(settings);
  if (!ages.length) return null;
  const oldest = Math.max(...ages);
  const bounds = [0, ...zones.slice(0, -1).map((zone) => zone.until), Math.max(zones.at(-1)!.until, oldest)];
  const share = 100 / zones.length;
  const position = (age: number) => {
    const zone = Math.max(0, bounds.findIndex((bound, index) => index > 0 && age <= bound) - 1);
    return 100 - (zone + (age - bounds[zone]) / (bounds[zone + 1] - bounds[zone])) * share;
  };
  return (
    <div
      className={styles.bkStripRetention}
      role="img"
      aria-label={`保留${settings.retention === "tiered" ? "约" : ""} ${ages.length} 份定时快照，最早约 ${describeAge(oldest)}前`}
    >
      <div className={styles.bkRetentionTrack}>
        <span className={styles.bkRetentionReach} style={{ left: `${position(oldest)}%` }} />
        {zones.slice(0, -1).map((zone) => (
          <b key={zone.until} style={{ left: `${position(zone.until)}%` }} />
        ))}
        {ages.map((age) => (
          <i key={age} style={{ left: `${position(age)}%` }} />
        ))}
      </div>
      <div className={styles.bkRetentionAxis}>
        <span className={styles.far}>{describeAge(bounds.at(-1)!)}前</span>
        {zones.slice(0, -1).map((zone) => (
          <span key={zone.until} style={{ left: `${position(zone.until)}%` }}>
            {zone.label}
          </span>
        ))}
        <span className={styles.now}>现在</span>
      </div>
    </div>
  );
}

function describeAge(hours: number): string {
  if (hours < 48) return `${hours} 小时`;
  if (hours < 24 * 60) return `${Math.round(hours / 24)} 天`;
  if (hours < 24 * 335) return `${Math.round(hours / 730)} 个月`;
  return `${Math.round((hours / 8760) * 10) / 10} 年`;
}
