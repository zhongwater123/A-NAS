import { Check, KeyRound, Plus, RotateCcw, Trash2 } from "lucide-react";
import { MotionConfig } from "motion/react";
import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";

import { APIError } from "../api/client";
import { relativeTime } from "../lib/time";
import { useDialogs, useToasts } from "../ui/feedback";
import { Modal } from "../ui/modal";
import {
  cancelJoin,
  type FamilyCatalog,
  type FamilyOverview,
  familyError,
  getCatalog,
  getFamily,
  issueRecoveryCode,
  joinFamily,
  recoverFamily,
  restoreBaby,
  revokeRecoveryCode,
} from "./api";
import { BabyAvatar, BabyDialog } from "./BabyDialog";
import { Channel } from "./Channel";
import { FamilyContext } from "./context";
import styles from "./family.module.css";

interface Props {
  userId: string;
  onShowPhoto: (assetId: string) => void;
  /** A baby's channel another window asks to show, read afresh; onIntentHandled hands it back. */
  intent?: { babyId: string };
  onIntentHandled?(handled: { babyId: string }): void;
}

// FamilyPanel is the 家庭中心 window. Accounts outside the family see how to
// join; members pick a baby in the narrow rail and read the channel beside it.
export function FamilyPanel({ userId, onShowPhoto, intent, onIntentHandled }: Props) {
  const [overview, setOverview] = useState<FamilyOverview>();
  const [catalog, setCatalog] = useState<FamilyCatalog>();
  const [failure, setFailure] = useState("");
  const [openAttempt, setOpenAttempt] = useState(0);
  const [selected, setSelected] = useState<string>();
  const [adding, setAdding] = useState(false);
  const [codeDialog, setCodeDialog] = useState(false);
  const [restoring, setRestoring] = useState(false);
  // Each request to show a channel reads it again, as photos may have joined it.
  const [opened, setOpened] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  // Only a newer applied overview supersedes an older reply. A failed
  // or abandoned intent must not discard a refresh after a saved edit.
  const reads = useRef<{ issued: number; applied: number; active: boolean; overview?: FamilyOverview }>({
    issued: 0,
    applied: 0,
    active: false,
  });
  const openedFor = useRef<Props["intent"]>(undefined);
  const { prompt, confirm, dialog } = useDialogs();
  const { toast, element: toasts } = useToasts();

  const acceptOverview = useCallback((next: FamilyOverview, read: number, preferredId?: string) => {
    const state = reads.current;
    if (!state.active || read <= state.applied) return false;
    state.applied = read;
    state.overview = next;
    setOverview(next);
    setSelected(
      (current) =>
        next.babies.find((baby) => baby.id === preferredId)?.id ??
        next.babies.find((baby) => baby.id === current)?.id ??
        next.babies[0]?.id,
    );
    return true;
  }, []);

  const reload = useCallback(async () => {
    const state = reads.current;
    if (!state.active) return undefined;
    const read = ++state.issued;
    try {
      const next = await getFamily();
      if (!acceptOverview(next, read)) return undefined;
      setFailure("");
      return next;
    } catch (caught) {
      if (state.active && state.issued === read) setFailure(familyError(caught));
      return undefined;
    }
  }, [acceptOverview]);

  // The window's parts read the family through context; a new value only
  // when the family or the catalog changes keeps them from reading again.
  const context = useMemo(
    () =>
      overview && catalog
        ? { userId, overview, catalog, reload, toast, prompt, confirm, container: root, onShowPhoto }
        : undefined,
    [userId, overview, catalog, reload, toast, prompt, confirm, onShowPhoto],
  );

  // An intent already waiting when the read starts can use that overview
  // if it names a visible baby. A later or unresolved intent is handled
  // by the ready panel, after a fresh read.
  const openingIntent = useEffectEvent(() => intent);
  const completeOpen = useEffectEvent(
    (family: FamilyOverview, shipped: FamilyCatalog, read: number, initiallyAsked: Props["intent"]) => {
      const requested = initiallyAsked === intent ? initiallyAsked : undefined;
      const asked = requested && family.babies.find((baby) => baby.id === requested.babyId);
      if (!acceptOverview(family, read, asked?.id)) return;
      setCatalog(shipped);
      setFailure("");
      openedFor.current = asked ? requested : undefined;
      if (asked && requested) onIntentHandled?.(requested);
    },
  );

  useEffect(() => {
    const state = reads.current;
    state.active = true;
    const read = ++state.issued;
    const asked = openingIntent();
    void Promise.all([getFamily(), getCatalog()]).then(
      ([family, shipped]) => completeOpen(family, shipped, read, asked),
      (caught: unknown) => {
        if (state.active && state.issued === read) setFailure(familyError(caught));
      },
    );
    return () => {
      // Replies from this attempt, including any refreshes, no longer belong
      // to the panel after closing it or replacing the opening attempt.
      state.active = false;
      state.applied = state.issued;
    };
  }, [openAttempt]);

  // Once open, an intent needs only a fresh overview. An intent replaced
  // before then is left to its successor.
  const ready = !!overview && !!catalog;
  const intentHandled = useEffectEvent((handled: { babyId: string }) => onIntentHandled?.(handled));
  useEffect(() => {
    if (!intent) {
      openedFor.current = undefined;
      return;
    }
    if (!ready || openedFor.current === intent) return;
    let current = true;
    const read = ++reads.current.issued;
    void getFamily()
      .then(
        (next) => {
          if (!current) return;
          const accepted = acceptOverview(next, read, intent.babyId);
          // If a newer read won, use its visible babies, not this reply's.
          if (reads.current.overview?.babies.some((baby) => baby.id === intent.babyId)) {
            if (!accepted) setSelected(intent.babyId);
            setOpened((value) => value + 1);
          }
        },
        () => undefined,
      )
      .finally(() => {
        if (current) intentHandled(intent);
      });
    return () => {
      current = false;
    };
  }, [acceptOverview, intent, ready]);

  if (failure && !ready) {
    return (
      <div className={styles.fcApp} ref={root}>
        <div className={styles.fcCentered}>
          <p className={styles.fcFailure}>{failure}</p>
          <button
            type="button"
            className={styles.fcSecondary}
            onClick={() => {
              setFailure("");
              setOpenAttempt((attempt) => attempt + 1);
            }}
          >
            重试
          </button>
        </div>
      </div>
    );
  }
  if (!overview || !catalog || !context) {
    return (
      <div className={styles.fcApp} ref={root}>
        <div className={styles.fcCentered}>
          <span className="loader" aria-label="正在打开家庭中心" />
        </div>
      </div>
    );
  }
  if (overview.me.status !== "member") {
    return (
      <div className={styles.fcApp} ref={root}>
        <JoinScreen
          overview={overview}
          roles={catalog.roles}
          onJoin={async (role, code) => {
            try {
              if (overview.recoveryRequired) await recoverFamily(code, role);
              else await joinFamily(role);
              await reload();
            } catch (caught) {
              toast({
                text:
                  overview.recoveryRequired && caught instanceof APIError && caught.code === "forbidden"
                    ? "恢复码无效，或家庭中已有成员。"
                    : familyError(caught),
                tone: "error",
              });
            }
          }}
          onCancel={async () => {
            try {
              await cancelJoin();
              await reload();
            } catch (caught) {
              toast({ text: familyError(caught), tone: "error" });
            }
          }}
        />
        {toasts}
      </div>
    );
  }

  const baby = overview.babies.find((item) => item.id === selected);
  return (
    <FamilyContext value={context}>
      {/* Motion follows the system: with reduced motion, things change in place. */}
      <MotionConfig reducedMotion="user">
        <div className={`${styles.fcApp} ${styles.fcLayout}`} ref={root}>
          <nav className={styles.fcRail} aria-label="宝宝">
            {overview.babies.map((item) => (
              <button
                key={item.id}
                type="button"
                className={`${styles.fcRailBaby} ${item.id === selected ? styles.active : ""}`}
                aria-current={item.id === selected ? "page" : undefined}
                onClick={() => setSelected(item.id)}
              >
                <BabyAvatar baby={item} className={styles.fcRailFace} />
                <span>{item.nickname || item.name}</span>
              </button>
            ))}
            {overview.me.guardian && (
              <button type="button" className={styles.fcRailAdd} onClick={() => setAdding(true)} aria-label="添加宝宝">
                <Plus size={18} />
              </button>
            )}
            {overview.me.guardian && (
              <button
                type="button"
                className={styles.fcRailAdd}
                aria-label="家庭恢复码"
                title="家庭恢复码"
                onClick={() => setCodeDialog(true)}
              >
                <KeyRound size={17} />
              </button>
            )}
            {overview.deletedBabies.length > 0 && (
              <button
                type="button"
                className={styles.fcRailTrash}
                onClick={() => setRestoring(true)}
                aria-label="最近删除的宝宝"
                title="最近删除的宝宝"
              >
                <Trash2 size={16} />
              </button>
            )}
          </nav>
          {baby ? (
            <Channel key={`${baby.id}:${opened}`} baby={baby} />
          ) : (
            <NoBabies guardian={overview.me.guardian} onAdd={() => setAdding(true)} />
          )}
          {codeDialog && overview.me.guardian && (
            <RecoveryCodeDialog container={root} onClose={() => setCodeDialog(false)} />
          )}
          {adding && (
            <BabyDialog
              onClose={() => setAdding(false)}
              onSaved={async (saved) => {
                setAdding(false);
                await reload();
                setSelected(saved.id);
              }}
            />
          )}
          {restoring && (
            <Modal title="最近删除的宝宝" container={root} onClose={() => setRestoring(false)}>
              <p className={styles.fcNote}>删除的频道保留 15 天，恢复后记录、录音和留言都会回来。</p>
              <ul className={styles.fcRows}>
                {overview.deletedBabies.map((deleted) => (
                  <li key={deleted.id}>
                    <BabyAvatar baby={deleted} className={styles.fcFace} />
                    <span className={styles.fcRowMain}>
                      {deleted.name}
                      <small>{deleted.deletedAt ? `删除于${relativeTime(deleted.deletedAt)}` : ""}</small>
                    </span>
                    <button
                      type="button"
                      className={styles.fcSecondary}
                      onClick={async () => {
                        try {
                          await restoreBaby(deleted.id);
                          await reload();
                          setSelected(deleted.id);
                          setRestoring(false);
                          toast({ text: `已恢复${deleted.name}的频道`, tone: "done" });
                        } catch (caught) {
                          toast({ text: familyError(caught), tone: "error" });
                        }
                      }}
                    >
                      <RotateCcw size={13} /> 恢复
                    </button>
                  </li>
                ))}
              </ul>
            </Modal>
          )}
          {dialog}
          {toasts}
        </div>
      </MotionConfig>
    </FamilyContext>
  );
}

function RecoveryCodeDialog({ container, onClose }: Pick<React.ComponentProps<typeof Modal>, "container" | "onClose">) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const issue = async () => {
    setBusy(true);
    try {
      setCode((await issueRecoveryCode()).code);
    } catch (caught) {
      setError(familyError(caught));
    } finally {
      setBusy(false);
    }
  };
  const revoke = async () => {
    setBusy(true);
    try {
      await revokeRecoveryCode();
      onClose();
    } catch (caught) {
      setError(familyError(caught));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title="家庭恢复码" container={container} onClose={onClose} busy={busy}>
      {code ? (
        <>
          <p>请将恢复码保存在安全的地方。关闭后无法再次查看。</p>
          <output aria-label="一次性家庭恢复码">{code}</output>
        </>
      ) : (
        <>
          <p>所有家人都退出或账号都被删除后，持码人可以恢复宝宝记录并成为家长。生成新码会立即使旧码失效。</p>
          <button type="button" disabled={busy} className={styles.fcPrimary} onClick={() => void issue()}>
            生成新恢复码
          </button>
          <button type="button" className={styles.fcSecondary} disabled={busy} onClick={() => void revoke()}>
            停用现有恢复码
          </button>
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </Modal>
  );
}

function NoBabies({ guardian, onAdd }: { guardian: boolean; onAdd: () => void }) {
  return (
    <div className={styles.fcBlank}>
      <h2>还没有宝宝</h2>
      {!guardian && <p>家长添加宝宝后会显示在这里。</p>}
      {guardian && (
        <button type="button" className={styles.fcPrimary} onClick={onAdd}>
          添加宝宝
        </button>
      )}
    </div>
  );
}

function JoinScreen({
  overview,
  roles,
  onJoin,
  onCancel,
}: {
  overview: FamilyOverview;
  roles: string[];
  onJoin: (role: string, code: string) => Promise<void>;
  onCancel: () => Promise<void>;
}) {
  const [role, setRole] = useState("");
  const [custom, setCustom] = useState("");
  const [busy, setBusy] = useState(false);
  const chosen = role === "其他" ? custom.trim() : role;
  const pending = overview.me.status === "pending" && !overview.recoveryRequired;
  const [code, setCode] = useState("");
  const submit = async () => {
    if (!chosen || busy) return;
    setBusy(true);
    await onJoin(chosen, code.trim());
    setBusy(false);
  };
  return (
    <div className={styles.fcJoin}>
      <div className={styles.fcJoinCard}>
        {pending ? (
          <>
            <h1>已申请加入</h1>
            <p>你申请以“{overview.me.role}”的身份加入家庭中心。</p>
            <p className={styles.fcWaiting}>等待家长批准</p>
            <button type="button" className={styles.fcLink} onClick={() => void onCancel()}>
              撤回申请
            </button>
          </>
        ) : (
          <>
            <h1>{overview.recoveryRequired ? "恢复家庭中心" : overview.exists ? "加入家庭中心" : "创建家庭中心"}</h1>
            <p>
              {overview.recoveryRequired
                ? "家庭中已没有成员。输入家长保存的恢复码，并选择恢复后的称呼。"
                : overview.exists
                  ? "选择你在家里的称呼，家长同意后加入。"
                  : "选择你在家里的称呼。创建家庭的人成为家长，可以添加宝宝、审批其他家人加入。"}
            </p>
            {overview.recoveryRequired && (
              <label>
                家庭恢复码
                <input
                  type="password"
                  autoComplete="off"
                  className={styles.fcInput}
                  value={code}
                  onChange={(event) => setCode(event.target.value)}
                />
              </label>
            )}
            <div className={styles.fcRoles} role="radiogroup" aria-label="我在家里是">
              {[...roles, "其他"].map((item) => (
                <button
                  key={item}
                  type="button"
                  role="radio"
                  aria-checked={role === item}
                  className={`${styles.fcRole} ${role === item ? styles.active : ""}`}
                  onClick={() => setRole(item)}
                >
                  {role === item && <Check size={13} />}
                  {item}
                </button>
              ))}
            </div>
            {role === "其他" && (
              <input
                className={styles.fcInput}
                placeholder="舅舅、姑姑、小姨…"
                maxLength={8}
                value={custom}
                onChange={(event) => setCustom(event.target.value)}
                aria-label="自己填写称呼"
                autoFocus
              />
            )}
            <button
              type="button"
              className={styles.fcPrimary}
              disabled={!chosen || busy || (overview.recoveryRequired && !code.trim())}
              onClick={() => void submit()}
            >
              {overview.recoveryRequired ? "恢复家庭" : overview.exists ? "申请加入" : "创建家庭"}
            </button>
            <p className={styles.fcNote}>宝宝的照片视频存进共享图库，NAS 上的每个账号都能在相册里看到。</p>
          </>
        )}
      </div>
    </div>
  );
}
