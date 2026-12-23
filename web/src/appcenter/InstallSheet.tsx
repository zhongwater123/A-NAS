import {
  ArrowUpRight,
  Boxes,
  Check,
  CircleAlert,
  Download,
  FileCode,
  FolderOpen,
  KeyRound,
  Network,
  RotateCcw,
  TriangleAlert,
  UserRound,
  Waypoints,
  X,
} from "lucide-react";
import { ReactNode, useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";

import { APIError, watchSession } from "../api/client";
import { readInTime } from "../api/readInTime";
import { validateAppJob } from "../appcenter.validators.generated";
import { AppJob, CatalogApp, InstallPlan, installApp, readPlan, uninstallApp } from "./api";
import styles from "./appcenter.module.css";
import {
  appURL,
  describeError,
  installFailed,
  leftoverText,
  mountLabels,
  openApp,
  runAsLabels,
  runtimeSummary,
  serviceText,
  useElapsed,
} from "./model";
import { AppIcon, JobOutput, Layer, Logins, Progress, RichText } from "./parts";

interface SheetProps {
  app: CatalogApp;
  onChanged: () => Promise<unknown>;
  onClose: () => void;
}

// Planning and reserving each have a 20s agent deadline. Preparation has
// a separate minute. Bound the receipt wait, not the background install.
const receiptLimit = 120_000;
// Center.Plan reads the catalog, looks up the Host identity and then asks
// the container agent to render the plan. Two agent calls can each take 20 s.
const planReadLimit = 60_000;

// The list has a server start time, not a request ID. A same-second or
// older record cannot establish a newer job; never compare it to this browser's clock.
function observedInstallStage(app: CatalogApp, previousStart?: string) {
  const job = app.job;
  if (job?.appId !== app.id || job.action !== "install" || !validateAppJob(job)) return;
  if (
    previousStart !== undefined &&
    !(Math.floor(Date.parse(job.startedAt) / 1000) > Math.floor(Date.parse(previousStart) / 1000))
  )
    return;
  if (job.state === "running" && app.state === "installing") return "running";
  if (job.state === "succeeded" && app.state === "installed") return "done";
  if (job.state === "failed" && (app.state === "available" || app.state === "failed")) return "failed";
}

// Plan → confirm → progress → result, in one sheet. Once the install is
// submitted, the stage follows the app's state from the server, so closing
// the sheet never stops the install.
export function InstallSheet({
  appId,
  observing,
  app,
  busyApp,
  offline,
  onChanged,
  onClose,
}: Omit<SheetProps, "app"> & {
  appId: string;
  observing: boolean;
  app?: CatalogApp;
  busyApp?: CatalogApp;
  offline: ReactNode;
}) {
  const [sameSession] = useState(watchSession);
  const authorized = sameSession();
  const [submitted, setSubmitted] = useState(observing);
  // The job this sheet started; until the list catches up, an earlier failed job is not ours.
  const [started, setStarted] = useState<AppJob>();
  const [plan, setPlan] = useState<InstallPlan>();
  // A sheet that opens before the install plans at once.
  const [planning, setPlanning] = useState(!observing);
  const [submitting, setSubmitting] = useState(false);
  const [failure, setFailure] = useState<string>();
  const [missingReceipt, setMissingReceipt] = useState<{ previousStart?: string; reason?: string }>();
  const [catalogLost, setCatalogLost] = useState(false);
  const [observedStart, setObservedStart] = useState(() =>
    observing && app && observedInstallStage(app) ? app.job?.startedAt : undefined,
  );
  const mounted = useRef(false);
  const deadline = useRef<number | undefined>(undefined);

  const planRead = useRef<AbortController>(undefined);
  const present = useRef(false);
  const attempted = submitting || submitted || missingReceipt !== undefined;
  const installable = app?.state === "available" || app?.state === "failed";
  const canReadPlan = authorized && installable;
  if (authorized && attempted && !app && !catalogLost) setCatalogLost(true);
  if (
    authorized &&
    !catalogLost &&
    observedStart === undefined &&
    app &&
    missingReceipt &&
    observedInstallStage(app, missingReceipt.previousStart)
  ) {
    setObservedStart(app.job?.startedAt);
  }
  const retirePlan = useCallback(() => {
    const previous = planRead.current;
    planRead.current = undefined;
    previous?.abort();
  }, []);
  useLayoutEffect(() => {
    present.current = canReadPlan;
    if (canReadPlan) return;
    retirePlan();
    // An unavailable or omitted app retires an unsubmitted plan, not the
    // user's already submitted or observed job. That operation still owns its receipt.
    if (!attempted || !authorized) onClose();
  }, [attempted, authorized, canReadPlan, onClose, retirePlan]);

  const fetchPlan = useCallback(async () => {
    if (!present.current || !sameSession()) return;
    retirePlan();
    const read = new AbortController();
    planRead.current = read;
    try {
      const next = await readInTime((signal) => readPlan(appId, signal), read.signal, planReadLimit);
      if (planRead.current === read && sameSession()) setPlan(next);
    } catch (error) {
      if (planRead.current !== read || !sameSession()) return;
      const problem =
        error instanceof DOMException && error.name === "TimeoutError" ? new APIError(0, "plan_read_timeout") : error;
      setFailure(describeError(problem));
    } finally {
      if (planRead.current === read) {
        planRead.current = undefined;
        setPlanning(false);
      }
    }
  }, [appId, retirePlan, sameSession]);
  const loadPlan = useCallback(() => {
    if (!present.current || !sameSession()) return;
    setPlanning(true);
    setPlan(undefined);
    return fetchPlan();
  }, [fetchPlan, sameSession]);
  const dismiss = useCallback(() => {
    retirePlan();
    onClose();
  }, [onClose, retirePlan]);
  // Plan once per opening; hiding or restoring the window does not replan.
  const planOnOpen = useEffectEvent(() => {
    if (!submitted) void fetchPlan();
  });
  useEffect(() => {
    mounted.current = true;
    // Let cleanup retire a development effect replay before it starts a plan.
    let open = true;
    queueMicrotask(() => {
      if (open) planOnOpen();
    });
    return () => {
      open = false;
      mounted.current = false;
      retirePlan();
      window.clearTimeout(deadline.current);
    };
  }, [retirePlan]);

  const confirm = async () => {
    if (!app || !plan || !installable) return;
    const previousStart = app.job?.startedAt;
    setSubmitting(true);
    setFailure(undefined);
    const controller = new AbortController();
    deadline.current = window.setTimeout(() => controller.abort(), receiptLimit);
    try {
      const job = await installApp(app.id, plan.digest, controller.signal);
      if (!mounted.current) return;
      if (!validateAppJob(job) || job.appId !== app.id || job.action !== "install") {
        throw new APIError(202, "malformed_response");
      }
      setStarted(job);
      setSubmitted(true);
    } catch (error) {
      if (!mounted.current) return;
      // A lost response from CommitInstall can also reach the browser
      // as a gateway error. Only a definite rejection allows another POST.
      if (
        error instanceof APIError &&
        (error.code === "apps_disabled" || (error.status >= 400 && error.status < 500 && error.status !== 408))
      ) {
        setFailure(describeError(error));
        if (error.code === "plan_changed") void loadPlan();
        return;
      }
      setMissingReceipt({
        previousStart,
        reason: error instanceof APIError && error.status >= 500 ? describeError(error) : undefined,
      });
    } finally {
      window.clearTimeout(deadline.current);
      setSubmitting(false);
    }
    void onChanged();
  };
  const retry = () => {
    setSubmitted(false);
    setStarted(undefined);
    setMissingReceipt(undefined);
    setCatalogLost(false);
    setObservedStart(undefined);
    setFailure(undefined);
    void loadPlan();
  };

  if (!authorized || (!installable && !attempted)) return null;

  const statusActions = (
    <footer className={styles.acSheetFoot}>
      <button className={styles.acBtn} onClick={dismiss}>
        关闭
      </button>
      <button className={`${styles.acBtn} primary`} onClick={() => void onChanged()}>
        <RotateCcw />
        刷新安装状态
      </button>
    </footer>
  );
  // Returning to the catalog is not proof about the operation whose view
  // lost its status. Only the same verified receipt or previously observed
  // job may resume this sheet; never use an unrelated job as its result.
  const expectedStart = started?.startedAt ?? observedStart;
  const resumed =
    catalogLost && app && expectedStart !== undefined && app.job?.startedAt === expectedStart
      ? observedInstallStage(app)
      : undefined;
  if (!app || (catalogLost && !resumed)) {
    return (
      <Layer key="catalog-missing" label="安装状态未确认" onDismiss={dismiss}>
        {offline}
        <div className={styles.acSheetBody}>
          <h2>安装状态未确认</h2>
          <p role="status">
            {app ? "当前应用清单没有能与这次安装对应的状态" : "当前应用清单没有返回这个应用"}
            ，不能据此判断安装结果。关闭此面板不会取消已开始的安装。
          </p>
        </div>
        {statusActions}
      </Layer>
    );
  }

  // One layer for every stage, so focus and the open animation carry over.
  const failed = installFailed(app) && (!started || app.job?.startedAt === started.startedAt);
  const observed = missingReceipt && observedInstallStage(app, missingReceipt.previousStart);
  const submittedStage = app.state === "installed" ? "done" : failed ? "failed" : "running";
  const stage = resumed ?? (missingReceipt ? (observed ?? "unconfirmed") : submitted ? submittedStage : "plan");
  const labels = {
    plan: "安装计划",
    unconfirmed: "安装状态未确认",
    running: "安装进度",
    done: "安装完成",
    failed: "安装失败",
  };
  return (
    <Layer label={labels[stage]} onDismiss={submitting ? undefined : dismiss}>
      {offline}
      {stage === "plan" && (
        <Review
          app={app}
          plan={plan}
          planning={planning}
          submitting={submitting}
          failure={failure}
          busyApp={busyApp}
          onConfirm={() => void confirm()}
          onReplan={() => {
            setFailure(undefined);
            void loadPlan();
          }}
          onClose={dismiss}
        />
      )}
      {stage === "unconfirmed" && (
        <>
          <SheetHead app={app} title={labels.unconfirmed} detail={app.title} />
          <div className={styles.acSheetBody}>
            <p role="alert">
              {missingReceipt?.reason && <>{missingReceipt.reason}。</>}
              未收到安装回执。请刷新查看应用状态；关闭此面板不会取消已开始的安装。
            </p>
          </div>
          {statusActions}
        </>
      )}
      {observed && (
        <div className={`${styles.acBannerNote} ${styles.warning}`} role="note">
          <CircleAlert />
          未收到安装回执，以下是应用的当前状态。
        </div>
      )}
      {stage === "running" && <Installing app={app} started={started} onClose={onClose} />}
      {stage === "done" && <Finished app={app} onClose={onClose} />}
      {stage === "failed" && <Failed app={app} onClose={onClose} onRetry={retry} />}
    </Layer>
  );
}

interface ReviewProps {
  app: CatalogApp;
  plan?: InstallPlan;
  planning: boolean;
  submitting: boolean;
  failure?: string;
  busyApp?: CatalogApp;
  onConfirm: () => void;
  onReplan: () => void;
  onClose: () => void;
}

function Review({ app, plan, planning, submitting, failure, busyApp, onConfirm, onReplan, onClose }: ReviewProps) {
  const blocker =
    busyApp && busyApp.id !== app.id
      ? `${busyApp.title} 正在${busyApp.state === "installing" ? "安装" : "卸载"}，完成后才能开始安装。`
      : undefined;
  return (
    <>
      <SheetHead
        app={app}
        title={`安装 ${app.title}`}
        detail={
          plan
            ? `版本 ${plan.version || app.version} · 确认后 A-NAS 将执行下列操作`
            : planning
              ? "正在生成安装计划…"
              : "没有取得可确认的安装计划"
        }
        onClose={submitting ? undefined : onClose}
      />
      <div className={styles.acSheetBody}>
        {failure && (
          <div className={`${styles.acBannerNote} ${styles.error}`} role="alert">
            <CircleAlert />
            {failure}
          </div>
        )}
        {planning && !plan && (
          <div className={styles.acSheetWait}>
            <Progress />
            <p>容器代理正在按 A-NAS 安装策略渲染 Compose 文件…</p>
          </div>
        )}
        {plan && <PlanReview app={app} plan={plan} />}
      </div>
      <footer className={styles.acSheetFoot}>
        {blocker ? (
          <small className={styles.acBlocker}>{blocker}</small>
        ) : (
          plan && (
            <small className={styles.acDigest} title={plan.digest}>
              计划摘要 {plan.digest.slice(0, 12)}
            </small>
          )
        )}
        <button className={styles.acBtn} onClick={onClose} disabled={submitting}>
          取消
        </button>
        {plan || planning ? (
          <button
            className={`${styles.acBtn} primary`}
            onClick={onConfirm}
            disabled={!plan || submitting || Boolean(blocker)}
          >
            {submitting ? "正在提交…" : "确认安装"}
          </button>
        ) : (
          <button className={`${styles.acBtn} primary`} onClick={onReplan}>
            <RotateCcw />
            重新生成计划
          </button>
        )}
      </footer>
    </>
  );
}

function PlanReview({ app, plan }: { app: CatalogApp; plan: InstallPlan }) {
  const sharedMounts = plan.mounts.filter((mount) => mount.kind === "shared");
  const shared = sharedMounts.length > 0;
  const writesShared = sharedMounts.some((mount) => !mount.readOnly);
  const counts = (["appdata", "shared", "system"] as const)
    .map((kind) => [kind, plan.mounts.filter((mount) => mount.kind === kind).length] as const)
    .filter(([, count]) => count > 0)
    .map(([kind, count]) => `${mountLabels[kind]} ${count} 个`);
  return (
    <section className={styles.acPlan} aria-label="安装内容">
      <p className={styles.acPlanLead}>容器不会获得特权、设备或宿主机网络，只能访问下面列出的文件夹。</p>
      {shared && (
        <div className={`${styles.acBannerNote} ${styles.warning}`}>
          <TriangleAlert />
          {writesShared
            ? `${app.title} 将能读写共享空间中的 ${sharedMounts.length} 个文件夹，与成员的权限相同；卸载时撤销，不能访问任何人的个人空间。`
            : `${app.title} 将能读取共享空间中的 ${sharedMounts.length} 个文件夹，不能修改或删除其中的文件；卸载时撤销，不能访问任何人的个人空间。`}
        </div>
      )}
      <div className={styles.acPlanList}>
        <PlanItem icon={<UserRound />} tone="identity" title="运行身份" summary={runtimeSummary(plan)}>
          <span className={styles.acPlanRow}>
            <code>{plan.identity.username}</code>UID {plan.identity.uid}
          </span>
          {(plan.services ?? []).map((service) => (
            <span key={service.service} className={styles.acPlanRow}>
              <em className={`${styles.acRunas} ${styles[service.runAs] ?? ""}`}>{runAsLabels[service.runAs]}</em>
              <code>{service.service}</code>
              <small>{serviceText(service, plan)}</small>
            </span>
          ))}
          {!shared && <small>只访问自己的应用数据，不能访问共享空间或个人空间。</small>}
        </PlanItem>
        {plan.credentials?.length ? (
          <PlanItem icon={<KeyRound />} tone="logins" title="登录信息" summary="随机生成，不用清单里人人可查的默认密码">
            <Logins credentials={plan.credentials} />
          </PlanItem>
        ) : null}
        <PlanItem
          icon={<FolderOpen />}
          tone="folders"
          title="使用文件夹"
          summary={counts.length ? counts.join(" · ") : "不使用宿主机文件夹"}
        >
          {plan.mounts.map((mount) => (
            <span key={`${mount.hostPath}:${mount.containerPath}`} className={styles.acPlanRow}>
              <em className={`${styles.acMount} ${styles[mount.kind] ?? ""}`}>
                {mountLabels[mount.kind]}
                {mount.readOnly ? " · 只读" : ""}
              </em>
              <code>{mount.hostPath}</code>
              {mount.purpose && <small>{mount.purpose}</small>}
            </span>
          ))}
        </PlanItem>
        <PlanItem
          icon={<Network />}
          tone="ports"
          title="开放端口"
          summary={plan.ports.length ? plan.ports.map((port) => port.hostPort).join("、") : "不开放端口"}
        >
          {plan.ports.map((port) => (
            <span key={`${port.hostPort}/${port.protocol}`} className={styles.acPlanRow}>
              <code>
                {port.hostPort}/{port.protocol}
              </code>
              → 容器 {port.containerPort}
              {port.purpose && <small>{port.purpose}</small>}
            </span>
          ))}
        </PlanItem>
        <PlanItem
          icon={<Waypoints />}
          tone="network"
          title="Docker 网络"
          summary={plan.networks.length ? `新建 ${plan.networks.length} 个网络` : "使用 Docker 默认网桥，不新建网络"}
        >
          {plan.networks.length > 0 && (
            <span className={styles.acPlanRow}>
              {plan.networks.map((name) => (
                <code key={name}>{name}</code>
              ))}
            </span>
          )}
          {plan.networks.length > 0 && <small>地址只从 {plan.addressPools.join("、")} 分配，不占用局域网网段</small>}
        </PlanItem>
        <PlanItem icon={<Download />} tone="images" title="拉取镜像" summary={`${plan.images.length} 个镜像`} folded>
          {plan.images.map((image) => (
            <code key={image}>{image}</code>
          ))}
        </PlanItem>
        <PlanItem
          icon={<Boxes />}
          tone="containers"
          title="创建容器"
          summary={`${plan.containers.length} 个容器`}
          folded
        >
          <span className={styles.acPlanRow}>
            {plan.containers.map((name) => (
              <code key={name}>{name}</code>
            ))}
          </span>
        </PlanItem>
      </div>
      <details className={styles.acCompose}>
        <summary>
          <FileCode />
          查看将运行的 Compose 文件
        </summary>
        <pre>{plan.compose}</pre>
      </details>
    </section>
  );
}

// A plan fact: a one-line summary, with the exact items below it or folded away.
function PlanItem({
  icon,
  tone,
  title,
  summary,
  folded,
  children,
}: {
  icon: ReactNode;
  tone: string;
  title: string;
  summary: string;
  folded?: boolean;
  children?: ReactNode;
}) {
  const head = (
    <>
      <span className={`${styles.acPlanIcon} ${styles[tone] ?? ""}`}>{icon}</span>
      <span className={styles.acPlanTitle}>
        <strong>{title}</strong>
        <span>{summary}</span>
      </span>
    </>
  );
  if (folded) {
    return (
      <details className={styles.acPlanItem}>
        <summary>{head}</summary>
        <div className={styles.acPlanDetail}>{children}</div>
      </details>
    );
  }
  return (
    <div className={styles.acPlanItem}>
      <div className={styles.acPlanSummary}>{head}</div>
      {children && <div className={styles.acPlanDetail}>{children}</div>}
    </div>
  );
}

function Installing({ app, started, onClose }: { app: CatalogApp; started?: AppJob; onClose: () => void }) {
  const job = started && started.startedAt !== app.job?.startedAt ? started : app.job;
  const elapsed = useElapsed(job?.startedAt, job?.state === "running");
  const latest = job?.output.at(-1);
  return (
    <>
      <div className={styles.acStage}>
        <span className={`${styles.acStageIcon} ${styles.busy}`}>
          <AppIcon app={app} size="lg" />
        </span>
        <h3>正在安装 {app.title}</h3>
        <p>拉取镜像和启动容器可能需要几分钟{elapsed && ` · 已用时 ${elapsed}`}</p>
        <Progress />
        <code className={styles.acLatest}>{latest ?? "正在准备文件夹与运行身份…"}</code>
        {job && <JobOutput job={job} />}
      </div>
      <footer className={styles.acSheetFoot}>
        <small>关闭后安装会在后台继续。</small>
        <button className={styles.acBtn} onClick={onClose}>
          在后台继续
        </button>
      </footer>
    </>
  );
}

function Finished({ app, onClose }: { app: CatalogApp; onClose: () => void }) {
  return (
    <>
      <div className={styles.acStage}>
        <span className={`${styles.acStageIcon} ${styles.ok}`}>
          <AppIcon app={app} size="lg" />
          <b>
            <Check />
          </b>
        </span>
        <h3>{app.title} 已安装</h3>
        <p>
          {app.running}/{app.total} 个容器运行中{app.webPort ? ` · 端口 ${app.webPort}` : ""}
        </p>
        {app.credentials?.length ? (
          <div className={styles.acStageLogins}>
            <strong>登录信息</strong>
            <Logins credentials={app.credentials} />
          </div>
        ) : null}
        {app.notes && (
          <div className={styles.acStageNotes}>
            <strong>使用须知</strong>
            <RichText text={app.notes} />
          </div>
        )}
      </div>
      <footer className={styles.acSheetFoot}>
        <button className={styles.acBtn} onClick={onClose}>
          完成
        </button>
        {appURL(app) && (
          <button
            className={`${styles.acBtn} primary`}
            onClick={() => {
              openApp(app);
              onClose();
            }}
          >
            打开 {app.title}
            <ArrowUpRight />
          </button>
        )}
      </footer>
    </>
  );
}

function Failed({ app, onClose, onRetry }: { app: CatalogApp; onClose: () => void; onRetry: () => void }) {
  const leftovers = leftoverText(app);
  return (
    <>
      <div className={styles.acStage}>
        <span className={`${styles.acStageIcon} ${styles.error}`}>
          <AppIcon app={app} size="lg" />
          <b>
            <X />
          </b>
        </span>
        <h3>{app.title} 没有安装成功</h3>
        <p role="alert">{app.job?.error || "Docker Compose 没有成功启动应用，详见下方输出。"}</p>
        {leftovers && (
          <div className={`${styles.acBannerNote} ${styles.warning}`} role="note">
            <TriangleAlert />
            <span>{leftovers}</span>
          </div>
        )}
        {app.job && <JobOutput job={app.job} open />}
      </div>
      <footer className={styles.acSheetFoot}>
        <button className={styles.acBtn} onClick={onClose}>
          关闭
        </button>
        <button className={`${styles.acBtn} primary`} onClick={onRetry}>
          <RotateCcw />
          重新查看安装计划
        </button>
      </footer>
    </>
  );
}

export interface UninstallTarget {
  state: CatalogApp["state"];
  job?: Pick<AppJob, "appId" | "action" | "startedAt" | "state">;
}

// Confirm the deployment/job that was actually shown, not just this stable app ID.
export function uninstallTarget(app: CatalogApp): UninstallTarget {
  const job = app.job;
  return {
    state: app.state,
    job: job && { appId: job.appId, action: job.action, startedAt: job.startedAt, state: job.state },
  };
}

function sameUninstallTarget(app: CatalogApp, target: UninstallTarget) {
  const before = target.job;
  const after = app.job;
  return (
    app.state === target.state &&
    (app.state === "installed" || app.state === "failed") &&
    before?.appId === after?.appId &&
    before?.action === after?.action &&
    before?.startedAt === after?.startedAt &&
    before?.state === after?.state
  );
}

function observedUninstall(app: CatalogApp | undefined) {
  const job = app?.job;
  if (!app || !job || !validateAppJob(job) || job.appId !== app.id || job.action !== "uninstall") return;
  if (job.state === "running" && app.state === "uninstalling") return "正在卸载";
  if (job.state === "succeeded" && app.state === "available") return "可安装";
  if (job.state === "failed" && app.state === "failed") return "卸载未完成";
}

function refusedUninstall(error: unknown) {
  // The engine's admission check returns these two business refusals before
  // starting an uninstall job. Treat other receipts conservatively.
  return (
    error instanceof APIError && error.status === 409 && (error.code === "app_busy" || error.code === "not_installed")
  );
}

type UninstallStage = { kind: "review" | "submitting" | "unknown" } | { kind: "accepted"; job: AppJob };

export function UninstallDialog({
  appId,
  app,
  target,
  busyApp,
  offline,
  listFailed,
  onChanged,
  onClose,
}: Omit<SheetProps, "app"> & {
  appId: string;
  app?: CatalogApp;
  target: UninstallTarget;
  busyApp?: CatalogApp;
  offline: ReactNode;
  listFailed: boolean;
}) {
  const [stage, setStage] = useState<UninstallStage>({ kind: "review" });
  const [failure, setFailure] = useState<string>();
  const mounted = useRef(false);
  const admitted = useRef(false);
  const deadline = useRef<number | undefined>(undefined);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      window.clearTimeout(deadline.current);
    };
  }, []);

  const eligible = !!app && sameUninstallTarget(app, target);
  const observed = observedUninstall(app);
  const reached = stage.kind === "accepted" && observed !== undefined && app?.job?.startedAt === stage.job.startedAt;
  // An unsubmitted confirmation cannot survive a different observed target.
  // A submitted receipt is still owned even if the app disappears from the list.
  useLayoutEffect(() => {
    if ((stage.kind === "review" && !eligible) || reached) onClose();
  }, [eligible, onClose, reached, stage.kind]);

  const confirm = async () => {
    if (admitted.current || stage.kind !== "review" || !app || !eligible || busyApp || listFailed) return;
    admitted.current = true;
    setStage({ kind: "submitting" });
    setFailure(undefined);
    // As for install, bound the client receipt wait, not the background job.
    const controller = new AbortController();
    deadline.current = window.setTimeout(() => controller.abort(), receiptLimit);
    try {
      const receipt = await uninstallApp(appId, controller.signal);
      if (!mounted.current) return;
      if (
        !validateAppJob(receipt) ||
        receipt.appId !== appId ||
        receipt.action !== "uninstall" ||
        receipt.state !== "running" ||
        !Number.isFinite(Date.parse(receipt.startedAt)) ||
        (target.job &&
          (!Number.isFinite(Date.parse(target.job.startedAt)) ||
            Date.parse(receipt.startedAt) < Date.parse(target.job.startedAt) ||
            (target.job.action === "uninstall" && Date.parse(receipt.startedAt) === Date.parse(target.job.startedAt))))
      ) {
        throw new APIError(202, "malformed_response");
      }
      setStage({ kind: "accepted", job: receipt });
    } catch (error) {
      if (!mounted.current) return;
      // This endpoint's definite rejections happen before admission. Transport,
      // gateway and malformed receipt errors cannot prove the job did not start.
      if (refusedUninstall(error)) {
        setFailure(describeError(error));
        await onChanged();
        if (!mounted.current) return;
        admitted.current = false;
        setStage({ kind: "review" });
        return;
      }
      setStage({ kind: "unknown" });
    } finally {
      window.clearTimeout(deadline.current);
    }
    void onChanged();
  };

  if ((stage.kind === "review" && !eligible) || reached) return null;
  if (stage.kind !== "review") {
    const waiting = stage.kind === "submitting";
    const accepted = stage.kind === "accepted";
    const label = waiting ? "正在等待卸载回执" : accepted ? "卸载已提交" : "卸载状态未确认";
    const currentJob = app?.job;
    const newerObserved =
      stage.kind === "unknown" &&
      observed &&
      currentJob &&
      (!target.job ||
        Math.floor(Date.parse(currentJob.startedAt) / 1000) > Math.floor(Date.parse(target.job.startedAt) / 1000));
    return (
      <Layer label={label} size="sm" onDismiss={waiting ? undefined : onClose}>
        {offline}
        <div className={styles.acSheetBody}>
          <h2>{label}</h2>
          <p role="status">
            {waiting
              ? "正在等待本次卸载的回执。"
              : accepted
                ? "已收到卸载回执，正在等待应用列表更新。关闭此对话框不会取消卸载。"
                : "未收到有效卸载回执，请刷新查看应用的当前状态。关闭此对话框不会取消已开始的卸载。"}
          </p>
          {newerObserved && <p>当前应用状态：{observed}。这不能证明上次请求的执行结果。</p>}
        </div>
        {!waiting && (
          <footer className={styles.acSheetFoot}>
            <button className={styles.acBtn} onClick={onClose}>
              关闭
            </button>
            <button className={`${styles.acBtn} primary`} onClick={() => void onChanged()}>
              <RotateCcw />
              刷新卸载状态
            </button>
          </footer>
        )}
      </Layer>
    );
  }

  if (!app) return null;
  return (
    <Layer label={`确认卸载${app.title}`} size="sm" onDismiss={onClose}>
      {offline}
      <div className={styles.acConfirm}>
        <AppIcon app={app} size="lg" />
        <h3>卸载 {app.title}？</h3>
        <ul>
          <li>
            <X />
            停止并删除它的容器、Docker 网络、匿名卷和未被其他容器使用的镜像
          </li>
          <li>
            <Check />
            保留应用数据与命名卷，重新安装后可继续使用
          </li>
          <li>
            <Check />
            如果它获得过共享空间的访问，立即撤销
          </li>
        </ul>
        {failure && (
          <div className={`${styles.acBannerNote} ${styles.error}`} role="alert">
            <CircleAlert />
            {failure}
          </div>
        )}
      </div>
      {busyApp && (
        <div className={`${styles.acBannerNote} ${styles.warning}`} role="status">
          {busyApp.title} 正在执行安装或卸载，完成后才能开始卸载。
        </div>
      )}
      <footer className={styles.acSheetFoot}>
        <button className={styles.acBtn} onClick={onClose}>
          取消
        </button>
        {listFailed && (
          <button className={styles.acBtn} onClick={() => void onChanged()}>
            <RotateCcw />
            刷新卸载状态
          </button>
        )}
        <button
          className={`${styles.acBtn} ${styles.danger}`}
          onClick={() => void confirm()}
          disabled={Boolean(busyApp) || listFailed}
        >
          确认卸载
        </button>
      </footer>
    </Layer>
  );
}

function SheetHead({
  app,
  title,
  detail,
  onClose,
}: {
  app: CatalogApp;
  title: string;
  detail: string;
  onClose?: () => void;
}) {
  return (
    <header className={styles.acSheetHead}>
      <AppIcon app={app} size="sm" />
      <div>
        <h3>{title}</h3>
        <p>{detail}</p>
      </div>
      {onClose && (
        <button className={styles.acIconBtn} aria-label="关闭" onClick={onClose}>
          <X />
        </button>
      )}
    </header>
  );
}
