import {
  Archive,
  ChevronLeft,
  CircleCheck,
  Database,
  HardDrive,
  Layers,
  type LucideIcon,
  Replace,
  TriangleAlert,
  Unplug,
  X,
} from "lucide-react";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";

import type { MissingDisk, StoragePlan, Volume, VolumeConversion, VolumeLayout, VolumeSpread } from "../api.generated";
import { HostState } from "../desktop/api";
import type { HostStateView } from "../desktop/useHostState";
import { formatBytes, formatNominalCapacity } from "../lib/bytes";
import { aboutDuration } from "../lib/time";
import { continueVolumeConversion, listUnfinishedStoragePlans, StorageStep } from "./api";
import { HostStateBanner, HostStatePending, isStale } from "./hostState";
import {
  conversionPercent,
  fits,
  layoutLabel,
  layouts,
  multiDiskLayouts,
  type ProgressSample,
  remainingSeconds,
  usableBytes,
  usedBytes,
} from "./layouts";
import { Banner, Callout, Group, IconTile, PageHeader, Pill, RefreshButton, type Tone } from "./parts";
import styles from "./settings.module.css";
import { type StoragePlanFlow, storageErrorText } from "./storagePlan";
import type { VolumesView } from "./useVolumes";

type Disk = HostState["disks"][number];

// A failed volume read is independent of device state and plan receipts.
export function VolumeReadNotice({ volumes }: { volumes: VolumesView }) {
  if (!volumes.error) {
    return volumes.historical ? <Banner tone="warning">正在更新数据卷状态，显示的是上次读取的结果。</Banner> : null;
  }
  return (
    <Banner tone="error">
      {volumes.historical ? "数据卷状态未能更新，显示的是上次读取的结果。" : "暂时无法读取数据卷状态。"} {volumes.error}
      <button className={`${styles.setBtn} ${styles.volumeReadAction}`} onClick={() => void volumes.refresh()}>
        重新读取数据卷
      </button>
    </Banner>
  );
}

// useUnfinishedPlan finds a plan that ran on the device while this page was
// away: a running one is shown at once, one that stopped is offered.
function useUnfinishedPlan(isAdmin: boolean, flow: StoragePlanFlow) {
  const [result, setResult] = useState<StoragePlan | "failed">();
  const [attempt, setAttempt] = useState(0);
  // A list read must not take over a plan the desktop already shows or is changing.
  const canRead = isAdmin && !flow.plan && !flow.busy;
  const { resume } = flow;
  useEffect(() => {
    if (!canRead) return;
    let current = true;
    listUnfinishedStoragePlans()
      .then((items) => {
        if (!current) return;
        const running = items.find((plan) => plan.state === "running");
        if (running) resume(running);
        setResult(running ? undefined : items[0]);
      })
      .catch(() => {
        if (current) setResult("failed");
      });
    return () => {
      current = false;
    };
  }, [canRead, resume, attempt]);
  return {
    stopped: canRead && result !== "failed" ? result : undefined,
    failed: canRead && result === "failed",
    refresh: () => {
      if (canRead) setAttempt((last) => last + 1);
    },
  };
}

export function StorageSection({
  host,
  volumes,
  isAdmin,
  flow,
}: {
  host: HostStateView;
  volumes: VolumesView;
  isAdmin: boolean;
  flow: StoragePlanFlow;
}) {
  const { snapshot, refresh: refreshHost } = host;
  // The wizard the administrator opened, until a plan takes its place.
  const [wizardOpen, setWizardOpen] = useState<WizardMode>();
  // Hide only the UI, not the desktop's unresolved receipt or its write guard.
  const [receiptCollapsed, setReceiptCollapsed] = useState(false);
  // It lasts as long as that receipt: the same plan may run again and lose the next one.
  if (receiptCollapsed && !flow.awaitingReceipt) setReceiptCollapsed(false);
  const volumeIsCurrent = volumes.items !== undefined && !volumes.historical && !volumes.error;
  const allowStorageWrites = isAdmin && !flow.awaitingReceipt && volumeIsCurrent;
  const { stopped, failed: planReadFailed, refresh: refreshPlan } = useUnfinishedPlan(isAdmin, flow);
  const planState = flow.plan?.state;
  useEffect(() => {
    if (planState === "succeeded") void refreshHost();
  }, [refreshHost, planState]);
  const disks = snapshot?.disks ?? [];
  const volume = volumes.items?.[0];
  const noVolume = volumes.items?.length === 0;
  // The host shows the disks of a volume that is not mounted as unassigned;
  // they still belong to it.
  const members = volume?.diskIds ?? [];
  const usable = disks.filter(
    (disk) => disk.role === "unassigned" && disk.eligibleForDataVolume && !members.includes(disk.id),
  );
  const canAdd = Boolean(
    volume &&
      volume.state === "available" &&
      !volume.conversion &&
      volume.spread?.state !== "running" &&
      usable.length > 0,
  );
  // A mirror without one of its disks takes only a disk in its place.
  const degraded = volume?.state === "degraded";
  const canReplace = degraded && volume?.layout === "mirror";
  const allowed: Record<WizardMode, boolean> = { create: noVolume, add: canAdd, replace: canReplace };
  const showWizard =
    isAdmin && !receiptCollapsed && (Boolean(flow.plan) || (wizardOpen !== undefined && allowed[wizardOpen]));
  const mode: WizardMode = flow.plan ? planModes[flow.plan.kind] : (wizardOpen ?? "create");
  const finish = () => {
    flow.dismiss();
    // Dismissing the plan changes its read revision.
    setWizardOpen(undefined);
  };
  return (
    <>
      <PageHeader
        title="存储"
        action={
          <RefreshButton
            label="刷新存储状态"
            busy={!flow.awaitingReceipt && host.refreshing}
            onClick={() => {
              if (isAdmin && flow.awaitingReceipt) {
                void flow.checkReceipt();
                if (!receiptCollapsed) return;
              }
              void volumes.refresh();
              void refreshHost();
              refreshPlan();
            }}
          />
        }
      />
      <VolumeReadNotice volumes={volumes} />
      {planReadFailed && <Banner tone="error">无法读取未完成的存储操作。点“刷新存储状态”重试。</Banner>}
      {receiptCollapsed && flow.plan && (
        <div className={`${styles.setCard} ${styles.spareCard}`}>
          <IconTile tone="danger" icon={TriangleAlert} size="lg" />
          <div>
            <h3>存储操作结果待确认</h3>
            <p>{planKinds[flow.plan.kind]}。点“刷新存储状态”继续核对，不要重复执行。</p>
          </div>
          <button className={styles.setBtn} onClick={() => setReceiptCollapsed(false)}>
            查看待确认计划
          </button>
        </div>
      )}
      {!showWizard && stopped && <StoppedPlan plan={stopped} onOpen={() => flow.resume(stopped)} />}
      {showWizard ? (
        <VolumeWizard
          mode={mode}
          disks={disks}
          volume={volume}
          flow={flow}
          canPlan={volumeIsCurrent}
          onClose={() => setWizardOpen(undefined)}
          onCollapseReceipt={() => setReceiptCollapsed(true)}
          onFinish={finish}
          onCancel={async () => {
            if (await flow.cancel()) setWizardOpen(undefined);
          }}
        />
      ) : volumes.items === undefined ? (
        !volumes.error && (
          <div className={`${styles.setCard} ${styles.setState} ${styles.compact}`}>
            <span className="loader" />
            <p>正在读取数据卷…</p>
          </div>
        )
      ) : noVolume ? (
        <div className={`${styles.setCard} ${styles.setEmpty}`} data-setting="volume">
          <span className={styles.setEmptyArt}>
            <Database />
          </span>
          <h3>{receiptCollapsed || volumes.historical ? "上次读取未发现数据卷" : "尚未创建数据卷"}</h3>
          {!receiptCollapsed && !volumes.historical && (
            <p>
              {isAdmin
                ? "选择空闲硬盘初始化为数据卷后，就可以开始存放文件、照片和共享内容。"
                : "文件、照片和共享内容都保存在数据卷中。尚未创建数据卷，请联系管理员初始化。"}
            </p>
          )}
          {allowStorageWrites && (
            <button className={`${styles.setBtn} primary`} onClick={() => setWizardOpen("create")}>
              初始化数据卷…
            </button>
          )}
        </div>
      ) : (
        volume && (
          <>
            <VolumeCard
              volume={volume}
              historical={volumes.historical}
              readAt={volumes.readAt}
              disks={disks}
              isAdmin={allowStorageWrites}
              onRefresh={volumes.refresh}
              onReplace={allowStorageWrites && canReplace ? () => setWizardOpen("replace") : undefined}
            />
            {allowStorageWrites && usable.length > 0 && !degraded && (
              <SpareDisks count={usable.length} volume={volume} canAdd={canAdd} onOpen={() => setWizardOpen("add")} />
            )}
          </>
        )
      )}
      <Group title="磁盘" aside={snapshot ? `${disks.length} 块` : undefined} anchor="disks">
        {!snapshot ? (
          <HostStatePending host={host} inline />
        ) : (
          <>
            {host.disconnected || isStale(snapshot) ? (
              <div className={styles.setCardBanner}>
                <HostStateBanner host={host} snapshot={snapshot} />
              </div>
            ) : null}
            {disks.length === 0 ? (
              <div className={`${styles.setState} ${styles.compact}`}>
                <HardDrive />
                <h4>未检测到磁盘</h4>
                <p>设备重新出现后会自动更新。</p>
              </div>
            ) : (
              disks.map((disk) => (
                <DiskRow key={disk.id} disk={disk} member={members.includes(disk.id)} historical={volumes.historical} />
              ))
            )}
          </>
        )}
      </Group>
    </>
  );
}

function StoppedPlan({ plan, onOpen }: { plan: StoragePlan; onOpen: () => void }) {
  return (
    <div className={`${styles.setCard} ${styles.spareCard}`}>
      <IconTile tone="danger" icon={TriangleAlert} size="lg" />
      <div>
        <h3>上次的存储操作没有完成</h3>
        <p>
          {planKinds[plan.kind]}
          {stoppedWhere(plan.step)}。可以查看原因并重试，已经完成的步骤不会重做。
        </p>
      </div>
      <button className={`${styles.setBtn} primary`} onClick={onOpen}>
        查看并处理
      </button>
    </div>
  );
}

function SpareDisks({
  count,
  volume,
  canAdd,
  onOpen,
}: {
  count: number;
  volume: Volume;
  canAdd: boolean;
  onOpen: () => void;
}) {
  const why = volume.conversion
    ? "数据卷转换完成后才能加入新硬盘。"
    : volume.spread?.state === "running"
      ? "文件分散完后才能加入新硬盘。"
      : volume.state !== "available"
        ? "数据卷在线且可写时才能加入新硬盘。"
        : volume.layout === "single"
          ? "可以加入数据卷，增加容量，或者让每个文件在两块硬盘上各有一份。"
          : `可以加入数据卷，增加容量；数据卷仍为${layoutLabel(volume.layout)}。`;
  return (
    <div className={`${styles.setCard} ${styles.spareCard}`}>
      <IconTile tone="accent" icon={HardDrive} size="lg" />
      <div>
        <h3>发现 {count} 块未使用的硬盘</h3>
        <p>{why}</p>
      </div>
      <button className={`${styles.setBtn} primary`} disabled={!canAdd} onClick={onOpen}>
        设置用途…
      </button>
    </div>
  );
}

function VolumeCard({
  volume,
  historical,
  readAt,
  disks,
  isAdmin,
  onRefresh,
  onReplace,
}: {
  volume: Volume;
  historical: boolean;
  readAt: number;
  disks: Disk[];
  isAdmin: boolean;
  onRefresh: () => Promise<void>;
  // onReplace opens the wizard that puts a new disk in place of a missing one.
  onReplace?: () => void;
}) {
  const usage = volumeUsage(volume);
  const online = volume.state === "available";
  const state =
    volume.restoring && online
      ? { label: "恢复中", tone: "accent" as Tone }
      : volume.conversion && online
        ? { label: "转换中", tone: "accent" as Tone }
        : volumeState(volume.state);
  const missing = volume.missingDisks ?? [];
  const members = (volume.diskIds ?? [])
    .filter((id) => !missing.some((disk) => disk.id === id))
    .map((id) => disks.find((disk) => disk.id === id) ?? { id, model: "未检测到的硬盘", capacityBytes: 0 });
  return (
    <div className={`${styles.setCard} ${styles.volCard}`} data-setting="volume">
      <div className={styles.volHead}>
        <IconTile tone="storage" icon={Database} size="lg" />
        <div>
          <h3>数据卷</h3>
          <p>
            Btrfs · {layoutLabel(volume.layout)} · {members.length + missing.length} 块硬盘
          </p>
        </div>
        <Pill tone={historical ? "neutral" : state.tone}>
          <span className={styles.setDot} />
          {historical ? `上次：${state.label}` : state.label}
        </Pill>
      </div>
      {usage.known ? (
        <div>
          <div className={styles.volNumbers}>
            <strong>{formatBytes(usage.used)}</strong>
            <span>已用，共 {formatBytes(usage.capacity)}</span>
            <em>{usage.percent}%</em>
          </div>
          <div
            className={`${styles.volBar} ${usage.percent >= 85 ? styles.high : ""}`}
            role="meter"
            aria-label="数据卷已用空间"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={usage.percent}
          >
            <span style={{ width: `${usage.percent}%` }} />
          </div>
          <div className={styles.volLegend}>
            <span>
              <i className={styles.used} />
              已用 {formatBytes(usage.used)}
            </span>
            <span>
              <i className={styles.free} />
              可用 {formatBytes(usage.available)}
            </span>
          </div>
        </div>
      ) : (
        // Missing usage is unknown, never "full".
        <p className={styles.volUnknown}>
          {usage.capacity > 0 ? `已用空间未知 · 共 ${formatBytes(usage.capacity)}` : "容量未知"}
        </p>
      )}
      {missing.length > 0 && (
        <section className={styles.volMissing} aria-label="缺少的硬盘">
          <TriangleAlert />
          <div>
            <strong>
              {historical ? "上次缺少" : "缺少"} {missing.length} 块硬盘
            </strong>
            {!historical && (
              <p>
                {volume.state === "degraded"
                  ? "在更换硬盘之前，新写入的数据只有一份。"
                  : "接回缺少的硬盘并重启设备后，数据卷恢复在线。"}
              </p>
            )}
          </div>
          {onReplace && (
            <button className={`${styles.setBtn} primary`} onClick={onReplace}>
              更换硬盘…
            </button>
          )}
        </section>
      )}
      {/* A volume without a disk converts nothing until the disk is back. */}
      {volume.conversion && volume.state !== "degraded" && (
        <ConversionProgress
          historical={historical}
          volume={volume}
          conversion={volume.conversion}
          restoring={Boolean(volume.restoring)}
          readAt={readAt}
          isAdmin={isAdmin}
          onRefresh={onRefresh}
        />
      )}
      {volume.restoring && !volume.conversion && (
        <section className={styles.volConvert} aria-label="恢复冗余">
          <div className={styles.volConvertHead}>
            <strong>{historical ? "上次正在恢复冗余" : "正在恢复冗余"}</strong>
          </div>
          <div className={styles.wizProgress} role="progressbar" aria-label="恢复冗余">
            <span />
          </div>
          {!historical && (
            <p className={styles.volConvertNote}>缺少硬盘期间写入的数据正在补上第二份，期间可以照常使用。</p>
          )}
        </section>
      )}
      {volume.spread && !volume.conversion && (
        <SpreadProgress
          volume={volume}
          spread={volume.spread}
          historical={historical}
          isAdmin={isAdmin}
          onRefresh={onRefresh}
        />
      )}
      {members.length + missing.length > 0 && (
        <ul className={styles.volMembers} aria-label="组成数据卷的硬盘">
          {members.map((disk) => (
            <li key={disk.id}>
              <HardDrive />
              <span>{diskName(disk)}</span>
              <small className={styles.setMono}>{shortID(disk.id)}</small>
              {disk.capacityBytes > 0 && <small>{formatBytes(disk.capacityBytes)}</small>}
            </li>
          ))}
          {missing.map((disk) => (
            <li key={disk.id} className={styles.missing}>
              <Unplug />
              <span>{disk.model || "型号未知"}</span>
              <Pill tone={historical ? "neutral" : "danger"}>{historical ? "上次缺少" : "缺少"}</Pill>
              <small className={styles.setMono}>{shortID(disk.id)}</small>
              {disk.capacityBytes ? <small>{formatBytes(disk.capacityBytes)}</small> : null}
            </li>
          ))}
        </ul>
      )}
      <div className={styles.volMeta}>
        <span>文件系统 UUID</span>
        <code>{volume.filesystemUuid ?? "等待 UUID"}</code>
      </div>
    </div>
  );
}

// ConversionProgress shows how far the volume has come converting to its
// layout. After it ran without a disk, the same conversion turns what was
// written meanwhile back into its layout: that is how it restores redundancy.
function ConversionProgress({
  volume,
  conversion,
  historical,
  restoring,
  readAt,
  isAdmin,
  onRefresh,
}: {
  volume: Volume;
  conversion: VolumeConversion;
  historical: boolean;
  restoring: boolean;
  readAt: number;
  isAdmin: boolean;
  onRefresh: () => Promise<void>;
}) {
  const { busy, error, resume } = useContinue(volume, onRefresh);
  // The speed is measured from the first progress this page saw, by when
  // each progress was read.
  const [first, setFirst] = useState<ProgressSample>();
  const restart = conversion.state !== "running" || !first || conversion.convertedBytes < first.bytes;
  const sample = restart ? { at: readAt, bytes: conversion.convertedBytes } : first;
  if (restart && (first?.at !== sample.at || first?.bytes !== sample.bytes)) setFirst(sample);
  const left = remainingSeconds(sample, readAt, conversion);
  const target = restoring ? "恢复冗余" : `转换为${layouts[volume.layout].name}`;
  const running = conversion.state === "running";
  const percent = conversionPercent(conversion);
  return (
    <section className={`${styles.volConvert} ${running ? "" : styles.waiting}`} aria-label="转换进度">
      <div className={styles.volConvertHead}>
        <strong>
          {historical ? "上次：" : ""}
          {running ? `正在${target}` : `${target}已暂停`}
        </strong>
        <em>{percent}%</em>
      </div>
      <div
        className={`${styles.volBar} convert`}
        role="progressbar"
        aria-label={target}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
      >
        <span style={{ width: `${percent}%` }} />
      </div>
      <p>
        已转换 {formatBytes(conversion.convertedBytes)}，共 {formatBytes(conversion.totalBytes)}
        {!historical && running && left !== undefined ? ` · 预计还需${aboutDuration(left)}` : ""}
      </p>
      {!historical && (
        <p className={styles.volConvertNote}>
          {running
            ? `${restoring ? "" : "转换"}期间可以照常使用，关机或重启后会自动继续。${volume.layout === "mirror" ? "完成前坏一块硬盘仍可能丢失文件。" : ""}`
            : "系统每 15 分钟会自动继续一次；停下来的原因记录在“日志”的系统日志中。"}
        </p>
      )}
      {!running && isAdmin && (
        <div className={styles.volConvertActions}>
          <button className={styles.setBtn} disabled={busy} onClick={() => void resume()}>
            {busy ? "正在继续…" : "继续转换"}
          </button>
        </div>
      )}
      {error && <Banner tone="error">{error}</Banner>}
    </section>
  );
}

// useContinue asks the Host Agent to continue a stopped conversion, or to
// spread a mirror again, now instead of at its next check.
function useContinue(volume: Volume, onRefresh: () => Promise<void>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const resume = async () => {
    setBusy(true);
    setError("");
    try {
      await continueVolumeConversion(volume.id);
      await onRefresh();
    } catch (caught) {
      setError(storageErrorText(caught));
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, resume };
}

// spreadText is what the card says of each state of a spread. Btrfs
// reports no progress for it, only the space still unusable.
const spreadText = {
  running: {
    title: "正在把文件分散到全部硬盘",
    note: "期间可以照常使用，关机或重启后会自动继续；完成前不能加入新硬盘。",
  },
  waiting: { title: "分散文件已暂停", note: "系统会在 15 分钟内接着分散；停下来的原因记录在“日志”的系统日志中。" },
  stopped: {
    title: "分散后仍有空间用不上",
    note: "原有硬盘剩余的空间太少，文件没能分散开。删除或移走一些文件后点“继续分散”；原因记录在“日志”的系统日志中。",
  },
} satisfies Record<VolumeSpread["state"], { title: string; note: string }>;

// SpreadProgress shows the space a mirror cannot use until its files are
// spread onto a disk that joined full ones, and a balance that still runs.
function SpreadProgress({
  volume,
  spread,
  historical,
  isAdmin,
  onRefresh,
}: {
  volume: Volume;
  spread: VolumeSpread;
  historical: boolean;
  isAdmin: boolean;
  onRefresh: () => Promise<void>;
}) {
  const { busy, error, resume } = useContinue(volume, onRefresh);
  const running = spread.state === "running";
  const text = spreadText[spread.state];
  return (
    <section className={`${styles.volConvert} ${running ? "" : styles.waiting}`} aria-label="分散文件">
      <div className={styles.volConvertHead}>
        <strong>
          {historical ? "上次：" : ""}
          {text.title}
        </strong>
      </div>
      {spread.unusableBytes > 0 && (
        <p>
          还有 {formatBytes(spread.unusableBytes)} 空间
          {spread.state === "stopped" ? "用不上" : "要等文件分散完才能使用"}
        </p>
      )}
      {!historical && <p className={styles.volConvertNote}>{text.note}</p>}
      {!running && isAdmin && (
        <div className={styles.volConvertActions}>
          <button className={styles.setBtn} disabled={busy} onClick={() => void resume()}>
            {busy ? "正在继续…" : "继续分散"}
          </button>
        </div>
      )}
      {error && <Banner tone="error">{error}</Banner>}
    </section>
  );
}

const reasonText: Record<string, string> = {
  missing_identity: "无法识别硬盘的稳定身份",
  duplicate_identity: "硬盘身份与其他设备重复，不能安全选择",
  missing_model: "设备未提供型号",
  missing_capacity: "未检测到存储介质或容量未知",
  read_only: "设备为只读，不能加入数据卷",
  invalid_device_name: "设备信息无效，不能加入数据卷",
  unsupported_transport: "USB 等外接硬盘不能加入数据卷",
  removable: "可移除设备不能加入数据卷",
  in_use: "正被挂载、磁盘阵列、LVM 或加密卷使用",
};

function ineligibleText(disk: Disk): string {
  return disk.ineligibleReasons
    .map((reason) => reasonText[reason])
    .filter(Boolean)
    .join("；");
}

// member marks a disk of the data volume, which the host shows as unassigned
// while the volume is not mounted.
function DiskRow({ disk, member, historical }: { disk: Disk; member: boolean; historical: boolean }) {
  const health = diskHealth(disk.health);
  const spare = disk.role === "unassigned" && !member;
  const role = {
    system: { label: "系统盘", tone: "neutral" as Tone },
    data: { label: "数据盘", tone: "accent" as Tone },
    unassigned: { label: "未使用", tone: "neutral" as Tone },
  }[disk.role];
  const shownRole =
    member && disk.role === "unassigned"
      ? { label: historical ? "上次数据盘" : "数据盘", tone: "neutral" as Tone }
      : role;
  // Only an unused disk needs a reason why it cannot join the volume; the
  // system disk and the volume's own disks are in use as they should be.
  const blocked = spare && !disk.eligibleForDataVolume ? ineligibleText(disk) : "";
  return (
    <div className={styles.setRow}>
      <IconTile tone={disk.rotational ? "hdd" : "ssd"} icon={HardDrive} size="lg" />
      <div className={styles.setRowText}>
        <span className={styles.diskName}>
          <strong>{diskName(disk)}</strong>
          <Pill tone={shownRole.tone} outline={spare}>
            {shownRole.label}
          </Pill>
          {spare && disk.filesystems.length > 0 && (
            <Pill tone="warning" outline>
              有旧数据
            </Pill>
          )}
        </span>
        <small>
          {disk.transport.toUpperCase()} · {disk.rotational ? "机械硬盘" : "固态存储"} ·{" "}
          <span className={styles.setMono}>{shortID(disk.id)}</span>
        </small>
        {blocked && <small className={styles.wizReason}>{blocked}</small>}
      </div>
      <div className={styles.diskEnd}>
        <strong
          title={
            disk.capacityBytes > 0
              ? `硬盘标称 ${formatNominalCapacity(disk.capacityBytes)}：厂商按 1000 进制计算，这里按 1024 进制（GiB），所以数字更小`
              : undefined
          }
        >
          {disk.capacityBytes > 0 ? formatBytes(disk.capacityBytes) : "容量未知"}
          {disk.capacityBytes > 0 && (
            <span className={styles.diskNominal}>标称 {formatNominalCapacity(disk.capacityBytes)}</span>
          )}
        </strong>
        <small className={`${styles[`tone-${health.tone}`] ?? ""}`}>
          <span className={styles.setDot} />
          {health.label}
          {disk.temperatureCelsius === undefined ? "" : ` · ${disk.temperatureCelsius}°C`}
        </small>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ Wizard

type WizardMode = "create" | "add" | "replace";

// The wizard that shows each kind of plan, and how each is named.
const planModes: Record<StoragePlan["kind"], WizardMode> = {
  create_volume: "create",
  add_disks: "add",
  replace_disk: "replace",
};
const planKinds: Record<StoragePlan["kind"], string> = {
  create_volume: "创建数据卷",
  add_disks: "把硬盘加入数据卷",
  replace_disk: "更换硬盘",
};
const executeLabels: Record<StoragePlan["kind"], string> = {
  create_volume: "清除硬盘并创建数据卷",
  add_disks: "清除硬盘并加入数据卷",
  replace_disk: "清除硬盘并重建镜像",
};
const afterErasing: Record<StoragePlan["kind"], string> = {
  create_volume: "创建新的数据卷。",
  add_disks: "加入数据卷。数据卷上已有的文件不受影响。",
  replace_disk: "替换缺少的硬盘并重建镜像。数据卷上已有的文件不受影响。",
};
const wizards: Record<WizardMode, { title: string; summary: string; tone: string; icon: LucideIcon }> = {
  create: { title: "初始化数据卷", summary: "把空闲硬盘格式化为 A-NAS 数据卷", tone: "danger", icon: TriangleAlert },
  add: { title: "设置硬盘用途", summary: "让新硬盘加入数据卷，增加容量或让文件多一份", tone: "storage", icon: Layers },
  replace: {
    title: "更换硬盘",
    summary: "用新硬盘替换缺少的硬盘，从另一块硬盘重建镜像",
    tone: "storage",
    icon: Replace,
  },
};

// minutesUntil is the whole minutes left before a time, none once it passed.
export const minutesUntil = (until: number, now: number) => Math.max(0, Math.ceil((until - now) / 60_000));

// useMinutesLeft counts the minutes left before a time and changes on its own
// as each one passes, so a plan's expiry shows without anything else
// rendering the page.
export function useMinutesLeft(until: number | undefined): number {
  const subscribe = useCallback(
    (changed: () => void) => {
      let timer = 0;
      const next = () => {
        if (until === undefined) return;
        const left = until - Date.now();
        if (!(left > 0)) return;
        // The count drops when the time left reaches the next whole minute.
        timer = window.setTimeout(
          () => {
            changed();
            next();
          },
          (left % 60_000 || 60_000) + 1,
        );
      };
      next();
      return () => window.clearTimeout(timer);
    },
    [until],
  );
  return useSyncExternalStore(subscribe, () => (until === undefined ? 0 : minutesUntil(until, Date.now())));
}

interface LayoutOption {
  layout: VolumeLayout;
  before?: number;
  after: number;
  fits: boolean;
}

// The wizard can be left at every step but while a plan runs: before a plan
// by closing it, with a plan that has not run by cancelling it, and once a
// plan ended by finishing it. An unknown receipt can be collapsed, not dismissed.
function VolumeWizard({
  mode,
  disks,
  volume,
  flow,
  canPlan,
  onClose,
  onCollapseReceipt,
  onFinish,
  onCancel,
}: {
  mode: WizardMode;
  disks: Disk[];
  volume?: Volume;
  flow: StoragePlanFlow;
  canPlan: boolean;
  onClose: () => void;
  onCollapseReceipt: () => void;
  onFinish: () => void;
  onCancel: () => Promise<void>;
}) {
  const { plan, busy, awaitingReceipt } = flow;
  const replacing = mode === "replace";
  // The new disk must hold what the missing one held.
  const missing = volume?.missingDisks ?? [];
  const needed = Math.max(0, ...missing.map((disk) => disk.capacityBytes ?? 0));
  const tooSmall = (disk: Disk) => replacing && disk.capacityBytes < needed;
  const candidates = disks.filter((disk) => disk.role === "unassigned");
  const eligible = candidates.filter((disk) => disk.eligibleForDataVolume && !tooSmall(disk));
  const [selected, setSelected] = useState<string[]>(() => (eligible.length === 1 ? [eligible[0].id] : []));
  const [stage, setStage] = useState<"disks" | "layout">("disks");
  const [layout, setLayout] = useState<VolumeLayout>("mirror");
  const members = mode === "add" && volume ? disks.filter((disk) => (volume.diskIds ?? []).includes(disk.id)) : [];
  const chosen = disks.filter((disk) => selected.includes(disk.id));
  const options = layoutOptions(mode, volume, members, chosen);
  const choice = options.find((option) => option.layout === layout && option.fits)
    ? layout
    : options.find((option) => option.fits)?.layout;
  // Disks join a volume on several disks in its layout; changing it would
  // give up what it protects, a step of its own. A replacement is always a
  // mirror again.
  const kept = mode === "add" && volume && volume.layout !== "single" ? volume.layout : undefined;
  const keptOption = options.find((option) => option.layout === kept);
  // A plan shows the layout step it was made with: an addition chose a
  // layout only when it converts the volume.
  const needsLayout = plan
    ? plan.kind === "add_disks"
      ? Boolean(plan.actions?.some((action) => action.kind === "convert_layout"))
      : plan.kind === "create_volume" && (plan.disks?.length ?? 0) > 1
    : mode === "add"
      ? !kept
      : mode === "create" && selected.length > 1;
  const steps =
    mode === "add"
      ? needsLayout
        ? ["硬盘与用途", "冗余方式", "核对计划", "执行"]
        : ["硬盘与用途", "核对计划", "执行"]
      : needsLayout
        ? ["选择硬盘", "冗余方式", "核对计划", "执行"]
        : ["选择硬盘", "核对计划", "执行"];

  const pending = !awaitingReceipt && (plan?.state === "planned" || plan?.state === "confirmed");
  const minutesLeft = useMinutesLeft(plan && pending ? Date.parse(plan.expiresAt) : undefined);
  const expired = Boolean(plan && pending && minutesLeft === 0);
  const running = !awaitingReceipt && (busy === "execute" || plan?.state === "running");
  const state = !plan
    ? stage
    : awaitingReceipt
      ? "unconfirmed"
      : running
        ? "running"
        : expired
          ? "expired"
          : plan.state;
  const review = steps.indexOf("核对计划");
  const stepIndex =
    state === "disks"
      ? 0
      : state === "layout"
        ? 1
        : state === "confirmed" || state === "running" || state === "unconfirmed"
          ? review + 1
          : state === "succeeded"
            ? steps.length
            : review;
  const { title, summary, tone, icon } = wizards[mode];
  const toggle = (id: string) =>
    setSelected((current) =>
      replacing ? [id] : current.includes(id) ? current.filter((value) => value !== id) : [...current, id],
    );
  const generate = () => {
    if (canPlan) void flow.generate(selected, needsLayout ? choice : undefined);
  };

  return (
    <section className={styles.wiz} aria-label={title}>
      <div className={styles.wizHead}>
        <IconTile tone={tone} icon={icon} size="lg" />
        <div>
          <h3>{title}</h3>
          <p>{summary}</p>
        </div>
        <span className={styles.wizHeadEnd}>
          {plan && (
            <Pill tone={awaitingReceipt ? "warning" : planTone(state)}>
              {awaitingReceipt ? "执行结果待确认" : planStateLabel(state)}
            </Pill>
          )}
          {!running && !awaitingReceipt && (
            <button
              className={styles.setIconBtn}
              aria-label={pending && !expired ? "取消计划并关闭" : `关闭${title}`}
              disabled={Boolean(busy)}
              onClick={() =>
                void (!plan
                  ? onClose()
                  : pending && !expired
                    ? onCancel()
                    : state === "succeeded"
                      ? onFinish()
                      : onCancel())
              }
            >
              <X />
            </button>
          )}
        </span>
      </div>
      <ol className={styles.wizSteps}>
        {steps.map((label, index) => (
          <li key={label} className={index < stepIndex ? styles.done : index === stepIndex ? styles.current : ""}>
            <b>{index < stepIndex ? <CircleCheck /> : index + 1}</b>
            {label}
          </li>
        ))}
      </ol>
      <div className={styles.wizBody}>
        {flow.error && <Banner tone="error">{flow.error}</Banner>}
        {awaitingReceipt && (
          <Banner tone="error">
            {flow.checkingReceipt
              ? "网络连接中断，正在核对这项计划的执行状态。"
              : "网络连接中断后，尚不能确认这项计划是否已执行。请点“刷新存储状态”继续核对。若一直无法确认，请先查看设备状态和操作记录，不要重复执行。"}
          </Banner>
        )}
        {!plan && stage === "disks" && (
          <>
            {mode === "add" && (
              <div className={styles.wizPurposes} role="radiogroup" aria-label="用途">
                <label className={`${styles.wizPurpose} ${styles.selected}`}>
                  <input type="radio" name="disk-purpose" checked readOnly />
                  <IconTile tone="storage" icon={Layers} />
                  <span>
                    <strong>加入数据卷</strong>
                    <small>
                      {kept
                        ? "增加容量，已有文件保持原样。"
                        : "增加容量，或者让每个文件在两块硬盘上各有一份。已有文件保持原样。"}
                    </small>
                  </span>
                </label>
                <label className={`${styles.wizPurpose} ${styles.disabled}`}>
                  <input type="radio" name="disk-purpose" disabled />
                  <IconTile tone="overview" icon={Archive} />
                  <span>
                    <strong>
                      用作备份盘<Pill>规划中</Pill>
                    </strong>
                    <small>定期把数据卷的快照备份到这块硬盘，防误删和勒索。</small>
                  </span>
                </label>
              </div>
            )}
            <p className={styles.wizLead}>
              {kept
                ? `选择要加入的硬盘。加入后数据卷仍为${layoutLabel(kept)}：`
                : mode === "add"
                  ? "选择要加入的硬盘："
                  : replacing
                    ? replacementLead(missing, needed)
                    : "选择一块或多块硬盘。只能使用非系统、非 USB、没有被使用且身份稳定的 SATA 或 NVMe 硬盘；选两块及以上可以组成镜像。"}
            </p>
            {candidates.length ? (
              <div className={styles.setCard} role="group" aria-label="候选硬盘">
                {candidates.map((disk) => {
                  const blocked = !disk.eligibleForDataVolume || tooSmall(disk);
                  return (
                    <label
                      key={disk.id}
                      className={`${styles.wizDisk} ${blocked ? styles.disabled : ""} ${selected.includes(disk.id) ? styles.selected : ""}`}
                    >
                      <input
                        type={replacing ? "radio" : "checkbox"}
                        name={replacing ? "replacement-disk" : undefined}
                        value={disk.id}
                        disabled={blocked || Boolean(busy)}
                        checked={selected.includes(disk.id)}
                        onChange={() => toggle(disk.id)}
                      />
                      <IconTile tone={disk.rotational ? "hdd" : "ssd"} icon={HardDrive} />
                      <span className={styles.setRowText}>
                        <span>
                          <strong>{diskName(disk)}</strong>
                          {disk.filesystems.length > 0 && (
                            <Pill tone="warning" outline>
                              有旧数据
                            </Pill>
                          )}
                        </span>
                        <small>
                          {disk.transport.toUpperCase()} · <span className={styles.setMono}>{shortID(disk.id)}</span>
                          {disk.filesystems.length > 0 ? ` · ${disk.filesystems.join("、")}` : ""}
                        </small>
                        {blocked && (
                          <small className={styles.wizReason}>
                            {(!disk.eligibleForDataVolume && ineligibleText(disk)) ||
                              (tooSmall(disk) ? "容量小于缺少的硬盘" : "不能使用这块硬盘")}
                          </small>
                        )}
                      </span>
                      <strong className={styles.wizDiskSize}>
                        {disk.capacityBytes > 0 ? formatBytes(disk.capacityBytes) : "容量未知"}
                      </strong>
                    </label>
                  );
                })}
              </div>
            ) : (
              <div className={`${styles.setCard} ${styles.setState} ${styles.compact}`}>
                <HardDrive />
                <h4>没有可用的硬盘</h4>
                <p>请接入一块空闲的 SATA 或 NVMe 硬盘。</p>
              </div>
            )}
            {keptOption && chosen.length > 0 && (
              <p className={styles.wizNote}>
                可用容量 {formatBytes(keptOption.before ?? 0)} → {formatBytes(keptOption.after)}
              </p>
            )}
          </>
        )}
        {!plan && stage === "layout" && (
          <>
            <p className={styles.wizLead}>
              {mode === "add"
                ? `加入后，数据卷由 ${members.length + chosen.length} 块硬盘组成。选择文件在这些硬盘上怎么存放：`
                : `选择文件在这 ${chosen.length} 块硬盘上怎么存放：`}
            </p>
            <div className={styles.wizLayouts} role="radiogroup" aria-label="冗余方式">
              {options.map((option) => {
                const info = layouts[option.layout];
                return (
                  <label
                    key={option.layout}
                    className={`${styles.wizLayout} ${choice === option.layout ? styles.selected : ""} ${option.fits ? "" : styles.disabled}`}
                  >
                    <input
                      type="radio"
                      name="volume-layout"
                      value={option.layout}
                      disabled={!option.fits}
                      checked={choice === option.layout}
                      onChange={() => setLayout(option.layout)}
                    />
                    <LayoutDiagram layout={option.layout} />
                    <span className={styles.wizLayoutText}>
                      <span className={styles.wizLayoutName}>
                        <strong>{info.name}</strong>
                        <Pill tone="neutral" outline>
                          {info.tag}
                        </Pill>
                        {option.layout === "mirror" && option.fits && <Pill tone="success">推荐</Pill>}
                      </span>
                      <small>{info.summary}</small>
                      <small className={`${styles.wizLayoutLoss} ${styles[`tone-${info.tone}`] ?? ""}`}>
                        {info.loss}
                      </small>
                      {!option.fits && (
                        <small className={styles.wizReason}>
                          已用 {formatBytes(usedBytes(volume) ?? 0)}，放不进加入后的 {formatBytes(option.after)}
                        </small>
                      )}
                    </span>
                    <span className={styles.wizLayoutSize}>
                      {option.before !== undefined && <small>{formatBytes(option.before)} →</small>}
                      <strong>{formatBytes(option.after)}</strong>
                      <small>可用</small>
                    </span>
                  </label>
                );
              })}
            </div>
            <p className={styles.wizNote}>冗余防的是硬盘损坏，不能代替备份：误删的文件从回收站和快照中找回。</p>
          </>
        )}
        {plan && (
          <PlanReview
            plan={plan}
            missing={missing}
            flow={flow}
            state={state}
            pending={pending}
            expired={expired}
            minutesLeft={minutesLeft}
          />
        )}
      </div>
      <div className={styles.wizFoot}>
        {awaitingReceipt && (
          <button className={styles.setBtn} onClick={onCollapseReceipt}>
            收起向导，查看存储概况
          </button>
        )}
        {!plan && stage === "disks" && (
          <>
            <p className={styles.wizWarn}>
              <TriangleAlert />
              所选硬盘上的全部数据都会被清除
            </p>
            <button className={styles.setBtn} onClick={onClose}>
              取消
            </button>
            {needsLayout ? (
              <button
                className={`${styles.setBtn} primary`}
                disabled={!selected.length}
                onClick={() => setStage("layout")}
              >
                下一步
              </button>
            ) : (
              <button
                className={`${styles.setBtn} primary`}
                disabled={!canPlan || !selected.length || Boolean(busy)}
                onClick={generate}
              >
                {busy === "plan" ? "正在生成…" : mode === "add" || replacing ? "生成计划" : "生成格式化计划"}
              </button>
            )}
          </>
        )}
        {!plan && stage === "layout" && (
          <>
            <button className={`${styles.setBtn} ${styles.wizBack}`} onClick={() => setStage("disks")}>
              <ChevronLeft />
              上一步
            </button>
            <button
              className={`${styles.setBtn} primary`}
              disabled={!canPlan || !choice || Boolean(busy)}
              onClick={generate}
            >
              {busy === "plan" ? "正在生成…" : mode === "add" ? "生成计划" : "生成格式化计划"}
            </button>
          </>
        )}
        {(state === "planned" || state === "confirmed") && (
          <button
            className={`${styles.setBtn} ${styles.wizBack}`}
            disabled={Boolean(busy)}
            onClick={() => void onCancel()}
          >
            {busy === "cancel" ? "正在取消…" : "取消计划"}
          </button>
        )}
        {state === "planned" && (
          <button
            className={`${styles.setBtn} primary`}
            disabled={flow.phrase !== plan?.confirmationPhrase || Boolean(busy)}
            onClick={() => void flow.confirm()}
          >
            {busy === "confirm" ? "正在确认…" : "确认计划"}
          </button>
        )}
        {state === "confirmed" && (
          <button
            className={`${styles.setBtn} ${styles.danger}`}
            disabled={Boolean(busy)}
            onClick={() => void flow.execute()}
          >
            {executeLabels[plan?.kind ?? "create_volume"]}
          </button>
        )}
        {state === "succeeded" && (
          <button className={`${styles.setBtn} primary`} onClick={onFinish}>
            完成
          </button>
        )}
        {(state === "expired" || state === "cancelled") && (
          <button className={`${styles.setBtn} primary`} onClick={flow.dismiss}>
            重新开始
          </button>
        )}
        {(state === "failed" || state === "needs_attention") && (
          <>
            <button
              className={`${styles.setBtn} ${styles.wizBack}`}
              disabled={Boolean(busy)}
              onClick={() => void onCancel()}
            >
              关闭
            </button>
            <button className={`${styles.setBtn} primary`} disabled={Boolean(busy)} onClick={() => void flow.execute()}>
              重试
            </button>
          </>
        )}
      </div>
    </section>
  );
}

function PlanReview({
  plan,
  missing,
  flow,
  state,
  pending,
  expired,
  minutesLeft,
}: {
  plan: StoragePlan;
  // missing are the disks a replacement takes the place of.
  missing: MissingDisk[];
  flow: StoragePlanFlow;
  state: string;
  pending: boolean;
  expired: boolean;
  minutesLeft: number;
}) {
  const disks = plan.disks ?? [];
  const adding = plan.kind === "add_disks";
  const replacing = plan.kind === "replace_disk";
  // A rebuild reports how far it has come.
  const rebuilt = plan.step === "replace" ? plan.progress : undefined;
  const leftovers = disks.flatMap((disk) =>
    (disk.signatures ?? []).map((signature) =>
      signature.label ? `${signature.type}（${signature.label}）` : signature.type,
    ),
  );
  const models = diskModels(disks);
  return (
    <>
      <h4 className={styles.wizTitle}>破坏性操作计划</h4>
      <dl className={styles.wizFacts}>
        <dt>操作</dt>
        <dd>{planKinds[plan.kind]}</dd>
        {replacing && missing.length > 0 && (
          <>
            <dt>替换</dt>
            <dd>{missing.map((disk) => missingName(disk).trim()).join("、")}</dd>
          </>
        )}
        {plan.layout && (
          <>
            <dt>冗余方式</dt>
            <dd>{layoutLabel(plan.layout)}</dd>
          </>
        )}
        {plan.capacityAfterBytes > 0 && (
          <>
            <dt>可用容量</dt>
            <dd>
              {plan.capacityBeforeBytes ? `${formatBytes(plan.capacityBeforeBytes)} → ` : "约 "}
              {formatBytes(plan.capacityAfterBytes)}
            </dd>
          </>
        )}
        <dt>计划有效期</dt>
        <dd>
          {new Date(plan.expiresAt).toLocaleString("zh-CN")}
          {pending && !expired ? `（还剩约 ${minutesLeft} 分钟）` : ""}
        </dd>
      </dl>
      <div className={styles.wizTargets} aria-label="将清除的硬盘">
        {disks.map((disk) => (
          <div key={disk.id} className={styles.wizTarget}>
            <HardDrive />
            <div>
              <strong>
                {diskName(disk)}
                <span>{formatBytes(disk.capacityBytes)}</span>
              </strong>
              <small>
                身份指纹 <code>{disk.fingerprint}</code>
              </small>
              <small>
                {disk.signatures?.length
                  ? `将清除：${disk.signatures.map((signature) => (signature.label ? `${signature.type}（${signature.label}）` : signature.type)).join("、")}`
                  : "未检测到文件系统签名"}
              </small>
            </div>
          </div>
        ))}
      </div>
      {state === "planned" && leftovers.length > 0 && (
        <Callout tone="warning" title="硬盘上有其他系统留下的数据">
          {leftovers.join("、")} 可能来自其他 NAS 或电脑，清除后无法恢复。请确认里面没有需要的文件再继续。
        </Callout>
      )}
      {(plan.actions?.length ?? 0) > 0 && (
        <ol className={styles.wizActions}>
          {plan.actions!.map((action) => (
            <li key={action.kind}>{action.description}</li>
          ))}
        </ol>
      )}
      {state === "planned" && (
        <label className={styles.wizConfirm}>
          <span>
            输入确认短语 <code>{plan.confirmationPhrase}</code> 以确认这是要清除的硬盘
          </span>
          <input
            className={styles.setInput}
            value={flow.phrase}
            onChange={(event) => flow.setPhrase(event.target.value)}
            autoComplete="off"
            spellCheck={false}
          />
        </label>
      )}
      {state === "confirmed" && (
        <Callout tone="danger" title="最后一步：执行后无法撤销">
          {models} 上的全部分区和数据将被永久清除，然后{afterErasing[plan.kind]}
        </Callout>
      )}
      {state === "running" && (
        <div className={styles.wizRunning} role="status">
          {rebuilt === undefined ? (
            <div className={styles.wizProgress}>
              <span />
            </div>
          ) : (
            <div
              className={`${styles.wizProgress} ${styles.measured}`}
              role="progressbar"
              aria-label="重建"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={rebuilt}
            >
              <span style={{ width: `${rebuilt}%` }} />
            </div>
          )}
          <p>
            {rebuilt !== undefined
              ? `正在重建 ${rebuilt}%`
              : (plan.step && stepTexts[plan.step]) || `正在${planKinds[plan.kind]}…`}
          </p>
          <p>操作在设备上进行，关闭这个窗口或页面不会打断它，回来时会看到结果。请勿关闭设备或断电。</p>
        </div>
      )}
      {state === "succeeded" &&
        (replacing ? (
          <Callout tone="success" title="硬盘已更换">
            数据卷正在后台恢复冗余，状态显示在数据卷卡片上。期间可以照常使用，也可以关闭这个窗口。
          </Callout>
        ) : adding ? (
          <Callout tone="success" title="硬盘已加入数据卷">
            数据卷正在后台转换为{layouts[plan.layout]?.name ?? "新的冗余方式"}
            ，进度显示在数据卷卡片上。转换期间可以照常使用，也可以关闭这个窗口。
          </Callout>
        ) : (
          <Callout tone="success" title="数据卷已创建">
            现在可以在文件管理和相册中存放内容了。
          </Callout>
        ))}
      {state === "expired" && (
        <Callout tone="warning" title="计划已过期">
          为保证硬盘身份没有变化，计划只在十分钟内有效。请重新开始。
        </Callout>
      )}
      {state === "cancelled" && (
        <Callout tone="warning" title="计划已取消">
          可以重新开始。
        </Callout>
      )}
      {(state === "failed" || state === "needs_attention") && (
        <Callout tone="danger" title={state === "failed" ? "执行失败" : "需要人工处理"}>
          {planKinds[plan.kind]}
          {stoppedWhere(plan.step)}
          {plan.failure ? `：${plan.failure}` : ""}。
          可以重试：设备会再核对一次硬盘身份，已经完成的步骤不会重做。重试仍不成功时，按运行手册导出日志并核对硬盘状态。
        </Callout>
      )}
    </>
  );
}

// replacementLead names the disk a new one takes the place of, and how large
// the new one must be.
function replacementLead(missing: MissingDisk[], needed: number): string {
  const size = needed > 0 ? `不小于 ${formatBytes(needed)} 的` : "";
  if (!missing.length) return `选择一块${size}硬盘替换缺少的硬盘：`;
  return `替换缺少的${missing.map(missingName).join("、")}。选择一块${size}硬盘：`;
}

// diskName is how a disk that is present is named: by its model, or, when it
// reports none, as the storage spec words it.
function diskName(disk: { model: string }): string {
  return disk.model || "未识别设备";
}

// diskModels names the disks a plan erases by model, counting the ones of the
// same model, as "2 块 ST500DM002": a mirror is usually two of a kind, and
// "ST500DM002、ST500DM002" read like one disk named twice.
function diskModels(disks: { model: string }[]): string {
  const counts = new Map<string, number>();
  for (const disk of disks) counts.set(diskName(disk), (counts.get(diskName(disk)) ?? 0) + 1);
  return [...counts].map(([name, count]) => (count > 1 ? `${count} 块 ${name}` : name)).join("、");
}

function missingName(disk: MissingDisk): string {
  return disk.model ? ` ${disk.model}（${shortID(disk.id)}）` : `硬盘（${shortID(disk.id)}）`;
}

function layoutOptions(mode: WizardMode, volume: Volume | undefined, members: Disk[], chosen: Disk[]): LayoutOption[] {
  const sizes = chosen.map((disk) => disk.capacityBytes);
  if (mode === "create")
    return multiDiskLayouts.map((layout) => ({ layout, after: usableBytes(layout, sizes), fits: true }));
  const memberSizes = members.map((disk) => disk.capacityBytes);
  const before = usableBytes(volume?.layout ?? "single", memberSizes);
  const used = usedBytes(volume);
  return multiDiskLayouts.map((layout) => {
    const after = usableBytes(layout, [...memberSizes, ...sizes]);
    return { layout, before, after, fits: fits(after, used) };
  });
}

// LayoutDiagram draws two disks and where the blocks of a few files land.
function LayoutDiagram({ layout }: { layout: VolumeLayout }) {
  const rows: Record<VolumeLayout, [string[], string[]]> = {
    single: [["a", "b", "c"], []],
    mirror: [
      ["a", "b", "c"],
      ["a", "b", "c"],
    ],
    span: [
      ["a", "b", "c"],
      ["d", "e", ""],
    ],
    stripe: [
      ["a", "c", "e"],
      ["b", "d", "f"],
    ],
  };
  return (
    <svg className={styles.wizDiagram} viewBox="0 0 76 44" aria-hidden="true">
      {rows[layout].map((blocks, disk) => (
        <g key={disk} transform={`translate(${disk * 40} 0)`}>
          <rect className={styles.ldDisk} x="1" y="1" width="34" height="42" rx="6" />
          {blocks.map(
            (block, row) =>
              block && (
                <rect
                  key={row}
                  className={`${styles[`ld-${block}`] ?? ""}`}
                  x="7"
                  y={8 + row * 11}
                  width="22"
                  height="7"
                  rx="2"
                />
              ),
          )}
        </g>
      ))}
    </svg>
  );
}

// The steps a plan goes through on the device, as it runs and where it stopped.
const stepTexts: Record<StorageStep, string> = {
  erase: "正在清除硬盘上的分区和签名…",
  format: "正在格式化，固态硬盘可能要几分钟…",
  mount: "正在挂载数据卷…",
  prepare: "正在准备空间与目录…",
  add_devices: "正在把硬盘加入数据卷…",
  replace: "正在重建镜像…",
};
const stepNames: Record<StorageStep, string> = {
  erase: "清除硬盘",
  format: "格式化",
  mount: "挂载",
  prepare: "准备空间",
  add_devices: "加入数据卷",
  replace: "重建",
};

function stoppedWhere(step?: StorageStep): string {
  return step ? `在“${stepNames[step]}”这一步停下了` : "没有完成";
}

export function volumeUsage(volume: Volume) {
  const capacity = volume.capacityBytes ?? 0;
  const known = capacity > 0 && volume.availableBytes !== undefined;
  const available = known ? Math.min(capacity, Math.max(0, volume.availableBytes!)) : 0;
  const used = capacity - available;
  return { known, capacity, available, used, percent: known ? Math.min(100, Math.round((used / capacity) * 100)) : 0 };
}

export function volumeState(state: Volume["state"]): { label: string; tone: Tone } {
  return {
    creating: { label: "创建中", tone: "accent" as Tone },
    available: { label: "在线", tone: "success" as Tone },
    degraded: { label: "缺少硬盘", tone: "danger" as Tone },
    unavailable: { label: "离线", tone: "danger" as Tone },
    read_only: { label: "只读", tone: "warning" as Tone },
  }[state];
}

function diskHealth(health: Disk["health"]): { label: string; tone: Tone } {
  return {
    healthy: { label: "健康", tone: "success" as Tone },
    warning: { label: "注意", tone: "warning" as Tone },
    critical: { label: "严重", tone: "danger" as Tone },
    unknown: { label: "健康未知", tone: "neutral" as Tone },
  }[health];
}

// Raw states stay visible next to the label because the runbooks name them.
function planStateLabel(state: string): string {
  const labels: Record<string, string> = {
    planned: "待确认",
    confirmed: "已确认",
    running: "执行中",
    succeeded: "已完成",
    failed: "失败",
    needs_attention: "需要人工处理",
    expired: "已过期",
    cancelled: "已取消",
  };
  return labels[state] ? `${labels[state]} · ${state}` : state;
}

function planTone(state: string): Tone {
  if (state === "succeeded") return "success";
  if (state === "failed" || state === "needs_attention") return "danger";
  if (state === "expired" || state === "cancelled") return "warning";
  return "accent";
}

function shortID(value: string): string {
  return value.length > 24 ? `${value.slice(0, 14)}…${value.slice(-6)}` : value;
}
