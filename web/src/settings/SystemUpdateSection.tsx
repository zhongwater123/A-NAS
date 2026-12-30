import {
  ArrowDownToLine,
  CircleAlert,
  CircleCheck,
  CircleFadingArrowUp,
  CircleX,
  LoaderCircle,
  type LucideIcon,
  PackageCheck,
  Power,
  RotateCcw,
  TriangleAlert,
} from "lucide-react";
import { Switch } from "radix-ui";
import { type FormEvent, useEffect, useRef, useState } from "react";

import { errorText } from "../api/errorMessages";
import { formatBytes } from "../lib/bytes";
import { calendarMoment, relativeTime } from "../lib/time";
import {
  requestSystemUpdate,
  type SystemUpdateAction,
  type SystemUpdateRecord,
  type SystemUpdateSettings,
  type SystemUpdateStatus,
  updateSystemUpdateSettings,
} from "../systemupdate/api";
import { reloadSystemUpdate, trackSystemUpdate, updateBusy, useSystemUpdate } from "../systemupdate/status";
import { byText, problemText, versionLabel, versionParts, waitingText } from "../systemupdate/texts";
import { Banner, Group, Modal, PageHeader, Pill, Row } from "./parts";
import styles from "./settings.module.css";

type Action = SystemUpdateAction["action"];
// The actions that ask first.
type Confirmed = "install" | "revert" | "restart";

function actionTarget(action: Confirmed, status: SystemUpdateStatus) {
  switch (action) {
    case "install":
      return status.phase === "ready" ? status.candidate : undefined;
    case "revert":
      return status.previous;
    case "restart":
      return status.phase === "restart-pending" ? status.target : undefined;
  }
}

// The page checks again when it opens and the last check is older than this.
const checkAfterMs = 60 * 60_000;

const suiteLabels: Record<string, string> = { release: "正式版", dev: "开发版" };

// SystemUpdateSection is Settings → 系统更新, for administrators
// (docs/specs/system-update.md): the state of the update with its one next
// step, the versions, the automatic download and install, and what happened.
export function SystemUpdateSection({ onOpenLogs }: { onOpenLogs: () => void }) {
  const { status, error: readError, pageVersion } = useSystemUpdate(true);
  const [sending, setSending] = useState<Action>();
  const [error, setError] = useState("");
  const [confirm, setConfirm] = useState<{ action: Confirmed; version: string }>();

  // Opening the page checks when the last check is an hour old.
  const looked = useRef(false);
  useEffect(() => {
    if (!status || looked.current) return;
    looked.current = true;
    const stale = !status.checkedAt || Date.now() - Date.parse(status.checkedAt) >= checkAfterMs;
    if (stale && !updateBusy(status) && status.problem?.code !== "not_installed")
      void trackSystemUpdate(requestSystemUpdate("check"), "action").catch(() => undefined);
  }, [status]);

  const act = async (action: Action) => {
    setSending(action);
    setError("");
    try {
      await trackSystemUpdate(requestSystemUpdate(action), "action");
      return true;
    } catch (caught) {
      setError(errorText(caught, "systemUpdate"));
      reloadSystemUpdate();
      return false;
    } finally {
      setSending(undefined);
    }
  };

  const header = <PageHeader title="系统更新" />;
  if (!status)
    return (
      <>
        {header}
        <Group>
          {readError ? (
            <Row label="无法读取更新状态" detail={errorText(readError, "systemUpdate")}>
              <button className={styles.setBtn} onClick={reloadSystemUpdate}>
                重试
              </button>
            </Row>
          ) : (
            <Row label="正在读取…" />
          )}
        </Group>
      </>
    );

  const updating = updateBusy(status);
  const busy = updating || sending !== undefined;
  const lastRead = readError !== undefined;
  if (confirm && (lastRead || updating || actionTarget(confirm.action, status) !== confirm.version))
    setConfirm(undefined);
  const ask = (action: Confirmed) => {
    const version = actionTarget(action, status);
    if (version) setConfirm({ action, version });
  };
  const changed = !lastRead && pageVersion && status.current && status.current !== pageVersion && !updating;
  return (
    <>
      {header}
      {changed && (
        <div className={`${styles.setBanner} ${styles.success} ${styles.updReload}`} role="status">
          <CircleCheck />
          <span>现在运行的是 A-NAS {versionLabel(status.current ?? "")}，刷新页面后使用它的界面</span>
          <button className={`${styles.setBtn} primary`} onClick={() => window.location.reload()}>
            刷新页面
          </button>
        </div>
      )}
      {error && (
        <Banner tone="error" onClose={() => setError("")}>
          {error}
        </Banner>
      )}
      <StatusCard
        status={status}
        readError={readError}
        sending={sending}
        onAct={(action) => (action === "install" || action === "restart" ? ask(action) : void act(action))}
      />
      <Group title="版本" anchor="update-version">
        <Row
          label={lastRead ? "上次读取的已安装版本" : "当前版本"}
          detail={status.installedAt ? `安装于 ${calendarMoment(status.installedAt)}` : undefined}
          value={<VersionValue version={status.current} />}
        />
        {status.candidate && status.phase !== "up-to-date" && (
          <Row
            label={lastRead ? "上次读取的新版本" : "新版本"}
            detail={status.downloadBytes > 0 ? `下载 ${formatBytes(status.downloadBytes)}` : undefined}
            value={<VersionValue version={status.candidate} />}
          />
        )}
        {status.image && (
          <Row
            label={lastRead ? "上次读取的系统映像" : "系统映像"}
            value={<span className={styles.setMono}>{status.image.base}</span>}
          />
        )}
        {status.suites.length > 0 && (
          <Row label="更新渠道" value={status.suites.map((suite) => suiteLabels[suite] ?? suite).join("与")} />
        )}
      </Group>
      <SettingsGroup settings={status.settings} image={status.image !== undefined} onError={setError} />
      <Group
        title="记录"
        anchor="update-records"
        aside={
          <button className={styles.setLink} onClick={onOpenLogs}>
            在日志中查看
          </button>
        }
      >
        {status.records.length === 0 && <Row label="还没有记录" />}
        {status.records.map((record) => (
          <RecordRow key={`${record.at} ${record.kind}`} record={record} />
        ))}
      </Group>
      {status.previous && (
        <Group anchor="update-revert">
          <button
            className={`${styles.setRow} ${styles.setRowCommand}`}
            disabled={busy || lastRead}
            onClick={() => ask("revert")}
          >
            回到上一版本 {versionLabel(status.previous)}
          </button>
        </Group>
      )}
      {confirm && (
        <ConfirmDialog
          kind={confirm.action}
          status={status}
          onClose={() => setConfirm(undefined)}
          onConfirm={async () => {
            // A refusal shows on the page, as the dialog closes.
            await act(confirm.action);
            setConfirm(undefined);
          }}
        />
      )}
    </>
  );
}

interface Presentation {
  tone: "success" | "accent" | "warning" | "danger";
  icon: LucideIcon;
  spin?: boolean;
  title: string;
  detail?: string;
  // note is a problem beside a state that is otherwise fine.
  note?: string;
  // progress is a share from 0 to 1, or null when it cannot be measured.
  progress?: number | null;
  action?: { action: Action; label: string };
  // why is what apt or a-nas-check said.
  why?: string;
}

function present(status: SystemUpdateStatus, restarting: boolean): Presentation {
  const { problem, settings } = status;
  const candidate = versionLabel(status.candidate ?? "");
  const why = problem?.detail && problem.code !== "disk_space" ? problem.detail : undefined;
  const note = problem ? problemText(problem) : undefined;
  const check = { action: "check" as const, label: "检查更新" };
  const restart = restarting ? "服务正在重启，恢复后自动刷新" : "安装时服务会重启，恢复后自动刷新";
  // On a device that runs the A-NAS image, a version with a new base is
  // written beside the one that runs, and a restart starts it.
  const needsRestart = status.image?.restart === true;
  switch (status.phase) {
    case "available":
      return {
        tone: "accent",
        icon: CircleFadingArrowUp,
        title: `有新版本 ${candidate}`,
        detail: status.downloadBytes > 0 ? `需要下载 ${formatBytes(status.downloadBytes)}` : undefined,
        note,
        why,
        action: { action: "download", label: "下载" },
      };
    case "downloading": {
      const { downloadBytes: total, downloadedBytes: done } = status;
      return {
        tone: "accent",
        icon: ArrowDownToLine,
        title: `正在下载 ${candidate}`,
        detail: total > 0 ? `${formatBytes(done)} / ${formatBytes(total)}` : undefined,
        progress: total > 0 ? Math.min(done / total, 1) : null,
      };
    }
    case "ready":
      return {
        tone: "accent",
        icon: CircleFadingArrowUp,
        title: `${candidate} 可以安装`,
        detail:
          status.waiting.length > 0
            ? `${status.waiting.map((what) => waitingText[what] ?? what).join("，")}，结束后可以安装`
            : settings.autoInstall
              ? `将在 ${settings.windowStart}–${settings.windowEnd} 之间自动安装${needsRestart ? "并重启" : ""}`
              : needsRestart
                ? "安装后需要重启设备"
                : undefined,
        note,
        why,
        action: { action: "install", label: "安装" },
      };
    case "installing":
      return {
        tone: "accent",
        icon: LoaderCircle,
        spin: true,
        title: `正在安装 ${versionLabel(status.target ?? "")}`,
        detail: needsRestart ? "正在写入新系统，服务照常运行" : restart,
        progress: null,
      };
    case "restart-pending": {
      const target = versionLabel(status.target ?? "");
      // A restart was asked for: the device goes down, then comes back.
      if (status.running || restarting)
        return {
          tone: "accent",
          icon: LoaderCircle,
          spin: true,
          title: "设备正在重启",
          detail: `重启后检查 ${target}，恢复后自动刷新`,
          progress: null,
        };
      return {
        tone: "accent",
        icon: Power,
        title: `${target} 已装好，重启后生效`,
        detail:
          status.waiting.length > 0
            ? `${status.waiting.map((what) => waitingText[what] ?? what).join("，")}，结束后可以重启`
            : settings.autoInstall
              ? `将在 ${settings.windowStart}–${settings.windowEnd} 之间自动重启`
              : undefined,
        action: { action: "restart", label: "立即重启" },
      };
    }
    case "rolling-back":
      return {
        tone: "accent",
        icon: LoaderCircle,
        spin: true,
        // After an install or a check that failed, the target is the version
        // that failed and the device goes back to the one it had; only when
        // an administrator went back is the target where it goes.
        title: `正在回到 ${versionLabel((problem ? status.current : status.target) ?? "")}`,
        detail: restart,
        progress: null,
      };
    case "rolled-back": {
      if (problem?.code === "rollback")
        return {
          tone: "danger",
          icon: CircleX,
          title: "回到原版本时出错",
          detail: "A-NAS 可能无法正常运行，请按部署手册的“回滚或恢复”处理",
          why,
          // A check that passes after the repair is what takes this away.
          action: check,
        };
      // A later failed check or unsuccessful manual revert is not the rollback.
      const record = status.records.find((record) => record.kind === "rolled-back");
      return {
        tone: "warning",
        icon: TriangleAlert,
        title: record?.version
          ? `${versionLabel(record.version)} ${problem?.code === "boot" ? "重启后没有通过开机检查" : "安装后检查没有通过"}，已回到 ${versionLabel(status.current ?? "")}`
          : `已回到 ${versionLabel(status.current ?? "")}`,
        // The title already says why the device went back from a new base.
        detail: problem?.code === "boot" ? undefined : note,
        why,
        action: check,
      };
    }
    case "check-failed":
      return {
        tone: "warning",
        icon: CircleAlert,
        title: "无法检查更新",
        detail: note,
        why,
        action: problem?.code === "not_installed" ? undefined : { action: "check", label: "重试" },
      };
    case "up-to-date": {
      const checked = status.current && status.checkedAt;
      return {
        tone: checked ? "success" : "accent",
        icon: checked ? PackageCheck : CircleAlert,
        title: checked ? "已是最新版本" : "尚未确认是否有更新",
        detail: status.checkedAt ? `上次检查于 ${relativeTime(status.checkedAt)}` : undefined,
        note,
        why,
        action: check,
      };
    }
  }
}

// StatusCard is the head of the page: where the update stands and its one
// next step.
function StatusCard({
  status,
  readError,
  sending,
  onAct,
}: {
  status: SystemUpdateStatus;
  readError?: unknown;
  sending?: Action;
  onAct: (action: Action) => void;
}) {
  const operating = updateBusy(status);
  const readFailed = readError !== undefined;
  const shown = present(status, readFailed && operating);
  // A queued action can set running before the phase changes. A failed read
  // cannot confirm the previously reported versions, even with work queued.
  const unconfirmed =
    readFailed && (status.phase === "up-to-date" || status.phase === "available" || status.phase === "ready");
  const Icon = unconfirmed ? CircleAlert : shown.icon;
  const { action } = shown;
  const retryRead = readFailed && !operating && (unconfirmed || action?.action === "restart");
  // A check runs without changing the phase; its button says so.
  const checking = (status.running && action?.action === "check") || sending === "check";
  const blocked = (action?.action === "install" || action?.action === "restart") && status.waiting.length > 0;
  return (
    <section
      className={`${styles.updHero} ${styles[unconfirmed ? "warning" : shown.tone] ?? ""}`}
      aria-label="更新状态"
      aria-live="polite"
      data-setting="update-status"
    >
      <span className={styles.updMark} aria-hidden="true">
        <Icon className={shown.spin ? "spinning" : ""} />
      </span>
      <div className={styles.updText}>
        <h3>{unconfirmed ? "无法读取更新状态" : shown.title}</h3>
        {unconfirmed && <p>{errorText(readError, "systemUpdate")}</p>}
        {shown.detail && <p>{unconfirmed ? `上次读取：${shown.detail}` : shown.detail}</p>}
        {shown.note && (
          <p className={styles.updNote}>
            <TriangleAlert aria-hidden="true" />
            {shown.note}
          </p>
        )}
        {status.spaceEstimateIncomplete && (
          <p className={styles.updNote}>
            <TriangleAlert aria-hidden="true" />
            部分软件包未提供安装大小，无法完整估算所需空间。
          </p>
        )}
        {shown.progress !== undefined && <Progress value={shown.progress} />}
        {shown.why && (
          <details className={styles.updWhy}>
            <summary>详细信息</summary>
            <pre>{shown.why}</pre>
          </details>
        )}
      </div>
      {action && (
        <button
          className={`${styles.setBtn} primary ${styles.updAction}`}
          disabled={status.running || sending !== undefined || (!retryRead && blocked)}
          onClick={retryRead ? reloadSystemUpdate : () => onAct(action.action)}
        >
          {checking && <LoaderCircle className="spinning" aria-hidden="true" />}
          {retryRead ? "重新读取状态" : checking ? "正在检查" : action.label}
        </button>
      )}
    </section>
  );
}

function Progress({ value }: { value: number | null }) {
  return (
    <div
      className={`${styles.updBar} ${value === null ? styles.indeterminate : ""}`}
      role="progressbar"
      aria-label="进度"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={value === null ? undefined : Math.round(value * 100)}
    >
      <i style={value === null ? undefined : { width: `${value * 100}%` }} />
    </div>
  );
}

// VersionValue shows a release as it is and a development build with its commit.
function VersionValue({ version }: { version?: string }) {
  if (!version) return <>—</>;
  const parts = versionParts(version);
  return (
    <span className={styles.updVersion} title={version}>
      {parts.release}
      {parts.dev && <Pill outline>开发版</Pill>}
      {parts.commit && <span className={styles.setMono}>{parts.commit}</span>}
    </span>
  );
}

const windowPattern = /^([01]\d|2[0-3]):[0-5]\d$/;

// SettingsGroup holds the automatic download and install. The install window
// is saved when a time field is left with both times valid.
function SettingsGroup({
  settings,
  image,
  onError,
}: {
  settings: SystemUpdateSettings;
  image: boolean;
  onError: (text: string) => void;
}) {
  const [saving, setSaving] = useState(false);
  const [draft, setDraft] = useState({ start: settings.windowStart, end: settings.windowEnd });
  const [seen, setSeen] = useState(settings);
  if (seen.windowStart !== settings.windowStart || seen.windowEnd !== settings.windowEnd) {
    setSeen(settings);
    setDraft({ start: settings.windowStart, end: settings.windowEnd });
  }
  const valid = windowPattern.test(draft.start) && windowPattern.test(draft.end) && draft.start !== draft.end;
  const save = async (next: SystemUpdateSettings) => {
    setSaving(true);
    onError("");
    try {
      await trackSystemUpdate(updateSystemUpdateSettings(next), "settings");
    } catch (caught) {
      onError(errorText(caught, "systemUpdate"));
    } finally {
      setSaving(false);
    }
  };
  const saveWindow = () => {
    if (!valid || (draft.start === settings.windowStart && draft.end === settings.windowEnd)) return;
    void save({ ...settings, windowStart: draft.start, windowEnd: draft.end });
  };
  return (
    <Group title="自动更新" anchor="update-settings">
      <div className={styles.setRow} data-setting="auto-download">
        <div className={styles.setRowText}>
          <span>自动下载新版本</span>
        </div>
        <Switch.Root
          className={styles.setSwitch}
          aria-label="自动下载新版本"
          checked={settings.autoDownload}
          disabled={saving}
          onCheckedChange={(autoDownload) => void save({ ...settings, autoDownload })}
        >
          <Switch.Thumb />
        </Switch.Root>
      </div>
      <div className={styles.setRow} data-setting="auto-install">
        <div className={styles.setRowText}>
          <span>自动安装</span>
          <small>{image ? "只在设定的时段内安装，需要时重启设备" : "只在设定的时段内安装，安装时服务会重启"}</small>
        </div>
        <Switch.Root
          className={styles.setSwitch}
          aria-label="自动安装"
          checked={settings.autoInstall}
          disabled={saving}
          onCheckedChange={(autoInstall) => void save({ ...settings, autoInstall })}
        >
          <Switch.Thumb />
        </Switch.Root>
      </div>
      {settings.autoInstall && (
        <div className={styles.setRow} data-setting="install-window">
          <div className={styles.setRowText}>
            <span>安装时段</span>
            {!valid && <small className={styles.updInvalid}>开始与结束要是两个不同的时间</small>}
          </div>
          <span className={styles.updWindow}>
            <input
              type="time"
              className={`${styles.setInput} ${styles.updTime}`}
              aria-label="安装时段开始"
              value={draft.start}
              disabled={saving}
              onChange={(event) => setDraft({ ...draft, start: event.target.value })}
              onBlur={saveWindow}
            />
            <span aria-hidden="true">–</span>
            <input
              type="time"
              className={`${styles.setInput} ${styles.updTime}`}
              aria-label="安装时段结束"
              value={draft.end}
              disabled={saving}
              onChange={(event) => setDraft({ ...draft, end: event.target.value })}
              onBlur={saveWindow}
            />
          </span>
        </div>
      )}
    </Group>
  );
}

const recordLooks: Record<SystemUpdateRecord["kind"], { icon: LucideIcon; tone: string }> = {
  updated: { icon: CircleCheck, tone: "success" },
  "rolled-back": { icon: TriangleAlert, tone: "warning" },
  reverted: { icon: RotateCcw, tone: "neutral" },
  "check-failed": { icon: CircleAlert, tone: "warning" },
  downloaded: { icon: ArrowDownToLine, tone: "neutral" },
  failed: { icon: CircleX, tone: "danger" },
};

function recordText(record: SystemUpdateRecord): string {
  const version = versionLabel(record.version ?? "");
  const from = versionLabel(record.from ?? "");
  switch (record.kind) {
    case "updated":
      return from ? `从 ${from} 更新到 ${version}` : `更新到 ${version}`;
    case "rolled-back":
      return record.problem?.code === "boot"
        ? `${version} 重启后没有通过开机检查，已回到 ${from}`
        : `${version} 安装后检查没有通过，已回到 ${from}`;
    case "reverted":
      return `从 ${from} 回到 ${version}`;
    case "check-failed":
      return "检查更新失败";
    case "downloaded":
      return `下载了 ${version}`;
    case "failed":
      return `安装 ${version} 没有完成`;
  }
}

function RecordRow({ record }: { record: SystemUpdateRecord }) {
  const look = recordLooks[record.kind];
  const meta = [calendarMoment(record.at), byText(record.by), record.problem ? problemText(record.problem) : ""];
  return (
    <div className={`${styles.setRow} ${styles.updRecord}`}>
      <look.icon className={`${styles.updRecordIcon} ${styles[look.tone] ?? ""}`} aria-hidden="true" />
      <div className={styles.setRowText}>
        <span>{recordText(record)}</span>
        <small>{meta.filter(Boolean).join(" · ")}</small>
      </div>
    </div>
  );
}

function ConfirmDialog({
  kind,
  status,
  onClose,
  onConfirm,
}: {
  kind: Confirmed;
  status: SystemUpdateStatus;
  onClose: () => void;
  onConfirm: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const current = versionLabel(status.current ?? "");
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    await onConfirm();
    setBusy(false);
  };
  const asked = confirmation(kind, status, current);
  return (
    <Modal title={asked.title} description={asked.description} busy={busy} onClose={onClose}>
      <form className={styles.setDialogForm} onSubmit={(event) => void submit(event)}>
        <footer>
          <button type="button" className={styles.setBtn} onClick={onClose} disabled={busy}>
            取消
          </button>
          <button className={`${styles.setBtn} primary`} disabled={busy} autoFocus>
            {busy ? "正在开始…" : asked.button}
          </button>
        </footer>
      </form>
    </Modal>
  );
}

// confirmation is what the dialog asks before an action that interrupts the
// services or restarts the device.
function confirmation(kind: Confirmed, status: SystemUpdateStatus, current: string) {
  const interrupted = "正在进行的上传、终端与相册整理会中断";
  switch (kind) {
    case "install": {
      const version = versionLabel(status.candidate ?? "");
      return {
        title: `安装 A-NAS ${version}？`,
        description: status.image?.restart
          ? `新系统写入备用分区，写入期间服务照常运行。之后重启设备生效，重启时${interrupted}；重启后的开机检查没有通过时，会自动回到 ${current}。`
          : `安装期间 A-NAS 的服务会重启，${interrupted}后重连。安装后的检查没有通过时，会自动回到 ${current}。`,
        button: "安装",
      };
    }
    case "restart":
      return {
        title: "重启设备？",
        description: `重启需要几分钟，期间无法访问 A-NAS，${interrupted}。${versionLabel(status.target ?? "")} 开机检查没有通过时，会自动回到 ${current}。`,
        button: "重启",
      };
    case "revert":
      return {
        title: `回到 A-NAS ${versionLabel(status.previous ?? "")}？`,
        description: `A-NAS 的服务会重启，${interrupted}后重连。之后不会再自动安装 ${current}，直到出现更新的版本。`,
        button: "回到这个版本",
      };
  }
}
