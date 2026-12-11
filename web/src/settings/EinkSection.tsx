import { QueryClient, QueryClientProvider, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Image, Pencil, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";

import { errorText } from "../api/errorMessages";
import {
  changeScreen,
  type EinkPairedScreen,
  type EinkPollMinutes,
  type EinkScreen,
  type EinkScreenChange,
  type EinkScreenRole,
  type EinkVisitor,
  type EinkVisitorWiFi,
  getVisitor,
  idleDays,
  listScreens,
  lowBattery,
  overdueAfterMs,
  pairScreen,
  pictureUrl,
  polls,
  removeScreen,
  roles,
  setVisitorWiFi,
  switchVisitor,
  visitorHours,
} from "../eink/api";
import { copyText } from "../lib/clipboard";
import { calendarMoment, relativeTime } from "../lib/time";
import { Banner, Field, Group, Modal, PageHeader, Pill, Row, RowMenu, useSettingsKit } from "./parts";
import styles from "./settings.module.css";

const queryKey = ["eink-screens"];

// EinkSection is Settings → 墨水屏, for administrators
// (docs/specs/eink-screens.md, “配对一块屏”): the paired screens, what each
// last said about itself, and pairing, renaming and removing them.
export function EinkSection() {
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: 1 } } }));
  return (
    <QueryClientProvider client={client}>
      <Screens />
    </QueryClientProvider>
  );
}

function Screens() {
  const cache = useQueryClient();
  const { toast } = useSettingsKit();
  const screens = useQuery({
    queryKey,
    queryFn: ({ signal }) => listScreens(signal),
    refetchInterval: 60_000,
  });
  const now = useNow();
  const [adding, setAdding] = useState(false);
  const [changing, setChanging] = useState<EinkScreen>();
  const [looking, setLooking] = useState<{
    screen: EinkScreen;
    at: number;
    failed?: boolean;
  }>();
  const [removing, setRemoving] = useState<EinkScreen>();
  const refresh = () => cache.invalidateQueries({ queryKey });
  const remove = useMutation({
    mutationFn: (screen: EinkScreen) => removeScreen(screen.id),
    onSuccess: (_, screen) => {
      setRemoving(undefined);
      toast({ text: `已移除“${screen.name}”，它的令牌不再有效。` });
      void refresh();
    },
    onError: (error) => toast({ text: errorText(error, "eink"), tone: "error" }),
  });
  return (
    <>
      <PageHeader
        title="墨水屏"
        action={
          <button type="button" className={`${styles.setBtn} primary`} onClick={() => setAdding(true)}>
            添加墨水屏
          </button>
        }
      />
      {screens.isError && <Banner tone="error">{errorText(screens.error, "einkList")}</Banner>}
      {/* Only on a NAS that serves screens: without the family service there is no visitor mode either. */}
      {screens.isSuccess && <Visitor />}
      <Group title="已配对的屏" anchor="eink-screens">
        {screens.data?.length === 0 && <div className={styles.setRow}>还没有配对的墨水屏</div>}
        {screens.data?.map((screen) => (
          <Row key={screen.id} label={screen.name} detail={describe(screen, now)}>
            {lapsed(screen, now) ? (
              <Pill tone="danger">超过 {idleDays} 天没来，请移除后重新添加</Pill>
            ) : (
              overdue(screen, now) && <Pill tone="warning">该来没来</Pill>
            )}
            {(screen.report?.battery ?? 100) <= lowBattery && <Pill tone="danger">该充电了</Pill>}
            <RowMenu
              label={`更多操作：${screen.name}`}
              items={[
                {
                  label: "看现在的画面",
                  icon: Image,
                  onSelect: () => setLooking({ screen, at: Date.now() }),
                },
                {
                  label: "改设置",
                  icon: Pencil,
                  onSelect: () => setChanging(screen),
                },
                {
                  label: "移除",
                  icon: Trash2,
                  danger: true,
                  onSelect: () => setRemoving(screen),
                },
              ]}
            />
          </Row>
        ))}
      </Group>
      {adding && <PairDialog onClose={() => setAdding(false)} onPaired={() => void refresh()} />}
      {looking && (
        <Modal title={`“${looking.screen.name}”现在的画面`} onClose={() => setLooking(undefined)}>
          <div className={styles.setDialogForm}>
            {looking.failed ? (
              <Banner tone="error">画面暂时画不出来，稍后再试。</Banner>
            ) : (
              <img
                className={styles.setEinkPicture}
                src={pictureUrl(looking.screen.id, looking.at)}
                alt={`“${looking.screen.name}”现在的画面`}
                width={800}
                height={480}
                onError={() => setLooking({ ...looking, failed: true })}
              />
            )}
            <p>这块屏下次整屏重画时就是这样。“NAS 需要管理员看一下”那一行只画在屏上，这里不显示。</p>
            <footer>
              <button type="button" className={`${styles.setBtn} primary`} onClick={() => setLooking(undefined)}>
                关闭
              </button>
            </footer>
          </div>
        </Modal>
      )}
      {changing && (
        <ChangeDialog screen={changing} onClose={() => setChanging(undefined)} onChanged={() => void refresh()} />
      )}
      {removing && (
        <Modal title={`移除“${removing.name}”？`} busy={remove.isPending} onClose={() => setRemoving(undefined)}>
          <div className={styles.setDialogForm}>
            <p>它的令牌马上失效，屏连不上满 1 小时会在左下角贴上“停止更新”。要再用就重新添加。</p>
            <footer>
              <button
                type="button"
                className={styles.setBtn}
                disabled={remove.isPending}
                onClick={() => setRemoving(undefined)}
              >
                取消
              </button>
              <button
                type="button"
                className={`${styles.setBtn} primary ${styles.danger}`}
                disabled={remove.isPending}
                onClick={() => remove.mutate(removing)}
              >
                {remove.isPending ? "正在移除…" : "移除"}
              </button>
            </footer>
          </div>
        </Modal>
      )}
    </>
  );
}

const visitorKey = ["eink-visitor"];

// Visitor is 访客模式 (docs/specs/eink-visitor-mode.md): one press turns
// every screen into the guests' Wi-Fi QR code for visitorHours.
function Visitor() {
  const cache = useQueryClient();
  const { toast } = useSettingsKit();
  const visitor = useQuery({
    queryKey: visitorKey,
    queryFn: ({ signal }) => getVisitor(signal),
    refetchInterval: 60_000,
  });
  const [editing, setEditing] = useState(false);
  const toggle = useMutation({
    mutationFn: (on: boolean) => switchVisitor(on),
    onSuccess: (state) => {
      cache.setQueryData(visitorKey, state);
      toast({
        text: state.until
          ? `访客模式已打开，各块屏下次来问时换成 Wi-Fi 二维码，${hourMinute(state.until)} 自动换回。`
          : "访客模式已关掉，各块屏下次来问时换回平时的画面。",
      });
    },
    onError: (error) => toast({ text: errorText(error, "eink"), tone: "error" }),
  });
  const state = visitor.data;
  const on = Boolean(state?.until);
  return (
    <Group title="访客模式" anchor="eink-visitor">
      {visitor.isError && <Banner tone="error">{errorText(visitor.error, "eink")}</Banner>}
      <Row
        label="来客人了"
        detail={
          on && state?.until
            ? `开着：所有屏显示访客 Wi-Fi 的二维码，${hourMinute(state.until)} 自动换回`
            : `打开后，所有屏下次来问时换成访客 Wi-Fi 的二维码，${visitorHours} 小时后自动换回；夜里屏不来问，按一下屏的电源键就换`
        }
      >
        <button
          type="button"
          className={`${styles.setBtn}${on ? "" : " primary"}`}
          disabled={!state?.ssid || toggle.isPending}
          onClick={() => toggle.mutate(!on)}
        >
          {on ? "现在关掉" : "打开访客模式"}
        </button>
      </Row>
      <Row
        label="访客 Wi-Fi"
        detail={
          state?.ssid
            ? `${state.ssid} · ${state.passwordConfigured ? "有密码" : "不用密码"}`
            : "还没填：先填好客人能连的 Wi-Fi，才能打开访客模式"
        }
      >
        <button type="button" className={styles.setBtn} onClick={() => setEditing(true)}>
          {state?.ssid ? "修改" : "填写"}
        </button>
      </Row>
      {editing && (
        <VisitorDialog
          visitor={state}
          onClose={() => setEditing(false)}
          onSaved={(saved) => cache.setQueryData(visitorKey, saved)}
        />
      )}
    </Group>
  );
}

function hourMinute(at: string): string {
  return new Date(at).toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function VisitorDialog({
  visitor,
  onClose,
  onSaved,
}: {
  visitor?: EinkVisitor;
  onClose: () => void;
  onSaved: (visitor: EinkVisitor) => void;
}) {
  const [ssid, setSsid] = useState(visitor?.ssid ?? "");
  const [password, setPassword] = useState("");
  const [open, setOpen] = useState(Boolean(visitor?.ssid) && !visitor?.passwordConfigured);
  const wifi: EinkVisitorWiFi = { ssid };
  if (open) wifi.password = "";
  else if (password) wifi.password = password;
  const needsPassword = !open && !password && !visitor?.passwordConfigured;
  const save = useMutation({
    mutationFn: () => setVisitorWiFi(wifi),
    onSuccess: (saved) => {
      onSaved(saved);
      onClose();
    },
  });
  return (
    <Modal title="访客 Wi-Fi" busy={save.isPending} onClose={onClose}>
      <form
        className={styles.setDialogForm}
        onSubmit={(event) => {
          event.preventDefault();
          if (ssid.trim() && !needsPassword && !save.isPending) save.mutate();
        }}
      >
        <p>
          访客模式打开时，屏上会印出这个 Wi-Fi 的名称、密码和二维码，挂在哪块屏前的人都能看到，建议填路由器的访客网络。
        </p>
        <Field label="Wi-Fi 名称">
          <input className={styles.setInput} value={ssid} onChange={(event) => setSsid(event.target.value)} />
        </Field>
        {/* VNAS never reads the password: it goes to the screens only. */}
        <div data-vnas-private="访客 Wi-Fi 的密码">
          <Field label="密码" hint={visitor?.passwordConfigured ? "不改就留空" : "8–63 个字符"}>
            <input
              data-picture-blank=""
              className={styles.setInput}
              type="password"
              autoComplete="new-password"
              value={password}
              disabled={open}
              onChange={(event) => setPassword(event.target.value)}
            />
          </Field>
        </div>
        <label>
          <input type="checkbox" checked={open} onChange={(event) => setOpen(event.target.checked)} />{" "}
          没有密码（开放网络）
        </label>
        {save.isError && <Banner tone="error">{errorText(save.error, "eink")}</Banner>}
        <footer>
          <button type="button" className={styles.setBtn} disabled={save.isPending} onClick={onClose}>
            取消
          </button>
          <button
            type="submit"
            className={`${styles.setBtn} primary`}
            disabled={save.isPending || !ssid.trim() || needsPassword}
          >
            {save.isPending ? "正在保存…" : "保存"}
          </button>
        </footer>
      </form>
    </Modal>
  );
}

// useNow is the time the page reads its warnings by, kept moving while it
// stays open: a screen that goes quiet answers the list the same way each
// poll, so nothing else would make the page look at the clock again.
function useNow(every = 30_000): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), every);
    return () => window.clearInterval(timer);
  }, [every]);
  return now;
}

// describe says what the screen shows, when it last asked, when it was told
// to ask again (at night that is 07:00 the next morning, whatever its
// daytime interval) and what it reported.
function describe(screen: EinkScreen, now: number): string {
  const role = roles.find((item) => item.role === screen.role);
  const shows = role && role.role !== "todo" ? [`放${role.name}`] : [];
  const every = screen.pollMinutes === 15 ? [] : [`白天每 ${screen.pollMinutes} 分钟来问`];
  if (!screen.seenAt) return [...shows, "还没来过", ...every].join(" · ");
  const parts = [...shows, `${relativeTime(screen.seenAt, now)}来过`];
  if (screen.nextAt) parts.push(`说好${calendarMoment(screen.nextAt, now)} 再来`);
  parts.push(...every);
  const report = screen.report;
  if (report?.battery !== undefined) parts.push(`电量 ${report.battery}%${report.charging ? "（充电中）" : ""}`);
  if (report?.firmware) parts.push(`固件 ${report.firmware}`);
  if (report?.fail) parts.push(`上次失败：${report.fail}`);
  if (report?.history) parts.push(`最近醒来：${report.history}`);
  return parts.join(" · ");
}

// lapsed tells a screen whose token no longer works: away more than idleDays
// since it last asked, or since it was added if it never did.
function lapsed(screen: EinkScreen, now: number): boolean {
  return now - Date.parse(screen.seenAt ?? screen.createdAt) > idleDays * 24 * 60 * 60 * 1000;
}

// overdue is “该来没来”: past the time the screen was told, by more than
// overdueAfterMs.
function overdue(screen: EinkScreen, now: number): boolean {
  return !!screen.nextAt && Date.parse(screen.nextAt) + overdueAfterMs < now;
}

function PairDialog({ onClose, onPaired }: { onClose: () => void; onPaired: () => void }) {
  const [name, setName] = useState("");
  const [paired, setPaired] = useState<EinkPairedScreen>();
  const [copied, setCopied] = useState<boolean>();
  const pair = useMutation({
    mutationFn: () => pairScreen(name.trim()),
    onSuccess: (result) => {
      setPaired(result);
      onPaired();
    },
  });
  if (paired) {
    return (
      <Modal title={`“${paired.screen.name}”已添加`} onClose={onClose}>
        <div className={styles.setDialogForm}>
          <p>把下面的令牌写进这块屏的配置。关掉这个窗口后再也看不到它；丢了就移除这块屏、重新添加。</p>
          {/* The whole token wraps in view, so it can be read off and typed in too. */}
          {/* VNAS never reads the token: it is for the screen only, so it is
              neither read as text nor drawn in a picture of the page. */}
          <div data-vnas-private="墨水屏的设备令牌">
            <Field label="设备令牌">
              <textarea
                data-picture-blank=""
                className={styles.setEinkToken}
                readOnly
                rows={2}
                value={paired.token}
                onFocus={(event) => event.target.select()}
              />
            </Field>
          </div>
          {copied === false && <Banner tone="error">无法复制，请手动选择令牌。</Banner>}
          <footer>
            <button type="button" className={styles.setBtn} onClick={() => setCopied(copyText(paired.token))}>
              {copied ? "已复制" : "复制令牌"}
            </button>
            <button type="button" className={`${styles.setBtn} primary`} onClick={onClose}>
              已经写好了
            </button>
          </footer>
        </div>
      </Modal>
    );
  }
  return (
    <Modal title="添加墨水屏" busy={pair.isPending} onClose={onClose}>
      <form
        className={styles.setDialogForm}
        onSubmit={(event) => {
          event.preventDefault();
          pair.mutate();
        }}
      >
        <Field label="名字" hint="放在哪里，例如“客厅”，1–6 个字">
          <input
            className={styles.setInput}
            value={name}
            maxLength={6}
            onChange={(event) => setName(event.target.value)}
          />
        </Field>
        {pair.isError && <Banner tone="error">{errorText(pair.error, "eink")}</Banner>}
        <footer>
          <button type="button" className={styles.setBtn} disabled={pair.isPending} onClick={onClose}>
            取消
          </button>
          <button type="submit" className={`${styles.setBtn} primary`} disabled={pair.isPending || !name.trim()}>
            {pair.isPending ? "正在添加…" : "添加"}
          </button>
        </footer>
      </form>
    </Modal>
  );
}

function ChangeDialog({
  screen,
  onClose,
  onChanged,
}: {
  screen: EinkScreen;
  onClose: () => void;
  onChanged: () => void;
}) {
  const [name, setName] = useState(screen.name);
  const [role, setRole] = useState(screen.role);
  const [pollMinutes, setPollMinutes] = useState(screen.pollMinutes);
  const changes: EinkScreenChange = {};
  if (name.trim() !== screen.name) changes.name = name.trim();
  if (role !== screen.role) changes.role = role;
  if (pollMinutes !== screen.pollMinutes) changes.pollMinutes = pollMinutes;
  const canSave = Boolean(name.trim()) && Object.keys(changes).length > 0;
  const save = useMutation({
    mutationFn: () => changeScreen(screen.id, changes),
    onSuccess: () => {
      onChanged();
      onClose();
    },
  });
  return (
    <Modal title={`“${screen.name}”的设置`} busy={save.isPending} onClose={onClose}>
      <form
        className={styles.setDialogForm}
        onSubmit={(event) => {
          event.preventDefault();
          if (canSave && !save.isPending) save.mutate();
        }}
      >
        <Field label="名字" hint="1–6 个字">
          <input
            className={styles.setInput}
            value={name}
            maxLength={6}
            onChange={(event) => setName(event.target.value)}
          />
        </Field>
        <Field label="放什么" hint="换了以后，下次来问整屏重画">
          <select
            className={styles.setInput}
            value={role}
            onChange={(event) => setRole(event.target.value as EinkScreenRole)}
          >
            {roles.map((item) => (
              <option key={item.role} value={item.role}>
                {item.label}
              </option>
            ))}
          </select>
        </Field>
        <Field label="白天隔多久来问" hint="越勤越费电；夜里一律等到 7:00">
          <select
            className={styles.setInput}
            value={pollMinutes}
            onChange={(event) => setPollMinutes(Number(event.target.value) as EinkPollMinutes)}
          >
            {polls.map((poll) => (
              <option key={poll.minutes} value={poll.minutes}>
                {poll.label}
              </option>
            ))}
          </select>
        </Field>
        {save.isError && <Banner tone="error">{errorText(save.error, "eink")}</Banner>}
        <footer>
          <button type="button" className={styles.setBtn} disabled={save.isPending} onClick={onClose}>
            取消
          </button>
          <button type="submit" className={`${styles.setBtn} primary`} disabled={save.isPending || !canSave}>
            {save.isPending ? "正在保存…" : "保存"}
          </button>
        </footer>
      </form>
    </Modal>
  );
}
