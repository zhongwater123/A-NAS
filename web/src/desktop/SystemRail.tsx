import { Clock3, Grid2X2, Home, LogOut, Monitor, Search, Settings, Share2, UserRound } from "lucide-react";
import {
  KeyboardEvent,
  ReactNode,
  RefObject,
  useCallback,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import type { Session, User } from "../api.generated";
import { composing } from "../lib/keys";
import { calendarDate, formatClock } from "../lib/time";
import { lastPointerWasTouch } from "../lib/touch";
import { PersonAvatar } from "../people/PersonAvatar";
import { displayName } from "../people/people";
import type { DesktopApp } from "./DesktopGrid";
import styles from "./desktop.module.css";
import { ignoreRestOfClicks } from "./launchClick";
import { searchApps } from "./launcherSearch";
import { useDesktopOrder } from "./useDesktopOrder";

// "windows": some app window is visible; "revealed": the rail hid them and can
// bring them back; "clear": the desktop is already in view.
export type DesktopView = "windows" | "revealed" | "clear";

type Popover = "launcher" | "account";

interface SystemRailProps {
  apps: DesktopApp[];
  session: Session;
  desktopView: DesktopView;
  settingsFocused: boolean;
  sharesFocused: boolean;
  // sharesUnread counts shares with something new: unopened or with replies.
  sharesUnread?: number;
  onOpenShares: () => void;
  onToggleDesktop: () => void;
  onOpenSettings: (section?: "account") => void;
  onLogout: () => void;
}

export function SystemRail({
  apps,
  session,
  desktopView,
  settingsFocused,
  sharesFocused,
  sharesUnread = 0,
  onOpenShares,
  onToggleDesktop,
  onOpenSettings,
  onLogout,
}: SystemRailProps) {
  const [popover, setPopover] = useState<Popover>();
  const launcherButton = useRef<HTMLButtonElement>(null);
  const accountButton = useRef<HTMLButtonElement>(null);
  const launcherID = useId();
  const accountID = useId();
  const { user } = session;
  const name = displayName(user);
  const roleLabel = user.role === "admin" ? "管理员" : "成员";
  const toggle = (next: Popover) => setPopover((current) => (current === next ? undefined : next));
  const close = (returnFocus: boolean) => {
    const trigger = popover === "launcher" ? launcherButton : accountButton;
    setPopover(undefined);
    if (returnFocus) trigger.current?.focus();
  };

  return (
    <>
      <aside className={styles.systemRail} aria-label="系统快捷栏">
        <div className={styles.railGroup}>
          <RailButton
            label="显示桌面"
            tip={desktopView === "revealed" ? "恢复窗口" : "显示桌面"}
            on={desktopView !== "windows"}
            pressed={desktopView !== "windows"}
            onClick={() => {
              setPopover(undefined);
              onToggleDesktop();
            }}
          >
            <Home />
          </RailButton>
          <RailButton
            ref={launcherButton}
            label="全部应用"
            popup={{ kind: "dialog", id: launcherID, expanded: popover === "launcher" }}
            onClick={() => toggle("launcher")}
          >
            <Grid2X2 />
          </RailButton>
          <RailButton
            label={sharesUnread ? `打开分享（${sharesUnread} 个有新内容）` : "打开分享"}
            tip={sharesUnread ? `分享 · ${sharesUnread} 个有新内容` : "分享"}
            on={sharesFocused}
            onClick={() => {
              setPopover(undefined);
              onOpenShares();
            }}
          >
            <Share2 />
            {sharesUnread > 0 && (
              <span className={styles.railBadge} aria-hidden="true">
                {sharesUnread > 99 ? "99+" : sharesUnread}
              </span>
            )}
          </RailButton>
        </div>
        <div className={styles.railSpacer} />
        <div className={styles.railGroup}>
          <RailButton
            label="打开设置"
            tip="设置"
            on={settingsFocused}
            onClick={() => {
              setPopover(undefined);
              onOpenSettings();
            }}
          >
            <Settings />
          </RailButton>
          <RailButton
            ref={accountButton}
            className={styles.railAccount}
            label={`账号（${name}）`}
            tip={`${name} · ${roleLabel}`}
            popup={{ kind: "menu", id: accountID, expanded: popover === "account" }}
            onClick={() => toggle("account")}
          >
            <PersonAvatar who={user} className={styles.railFace} />
          </RailButton>
        </div>
      </aside>

      {popover === "launcher" && (
        <DismissableLayer
          id={launcherID}
          className={styles.launcher}
          role="dialog"
          label="全部应用"
          trigger={launcherButton}
          onDismiss={close}
        >
          <Launcher
            apps={apps}
            onLaunch={(app) => {
              setPopover(undefined);
              app.onClick?.();
            }}
          />
        </DismissableLayer>
      )}
      {popover === "account" && (
        <DismissableLayer
          id={accountID}
          className={styles.accountPopover}
          label="账号"
          trigger={accountButton}
          onDismiss={close}
        >
          <AccountMenu
            user={user}
            roleLabel={roleLabel}
            session={describeSession(session.expiresAt)}
            onAccount={() => {
              setPopover(undefined);
              onOpenSettings("account");
            }}
            onLogout={() => {
              setPopover(undefined);
              onLogout();
            }}
          />
        </DismissableLayer>
      )}
    </>
  );
}

interface RailButtonProps {
  label: string;
  tip?: string;
  on?: boolean;
  pressed?: boolean;
  popup?: { kind: "dialog" | "menu"; id: string; expanded: boolean };
  className?: string;
  ref?: RefObject<HTMLButtonElement | null>;
  onClick: () => void;
  children: ReactNode;
}

function RailButton({
  label,
  tip = label,
  on,
  pressed,
  popup,
  className = "",
  ref,
  onClick,
  children,
}: RailButtonProps) {
  return (
    <button
      ref={ref}
      className={`${styles.railButton} ${on ? styles.on : ""} ${className}`}
      aria-label={label}
      aria-pressed={pressed}
      aria-haspopup={popup?.kind}
      aria-expanded={popup?.expanded}
      aria-controls={popup?.expanded ? popup.id : undefined}
      onClick={onClick}
    >
      {children}
      <span className={styles.railTip} aria-hidden="true">
        {tip}
      </span>
    </button>
  );
}

// DismissableLayer closes its popover on Escape, on a pointer press outside it
// and its trigger, and when keyboard focus leaves both.
function DismissableLayer({
  id,
  className,
  role,
  label,
  trigger,
  onDismiss,
  children,
}: {
  id: string;
  className: string;
  role?: "dialog";
  label: string;
  trigger: RefObject<HTMLButtonElement | null>;
  onDismiss: (returnFocus: boolean) => void;
  children: ReactNode;
}) {
  const layer = useRef<HTMLElement>(null);
  const dismiss = useEffectEvent(onDismiss);

  useEffect(() => {
    const inside = (target: EventTarget | null) =>
      target instanceof Node && Boolean(layer.current?.contains(target) || trigger.current?.contains(target));
    const pointer = (event: PointerEvent) => {
      if (!inside(event.target)) dismiss(false);
    };
    const key = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape" && !composing(event)) dismiss(true);
    };
    window.addEventListener("pointerdown", pointer);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("pointerdown", pointer);
      window.removeEventListener("keydown", key);
    };
  }, [trigger]);

  return (
    <section
      ref={layer}
      id={id}
      className={className}
      role={role}
      aria-label={label}
      onBlur={(event) => {
        const next = event.relatedTarget;
        if (next instanceof Node && !layer.current?.contains(next) && !trigger.current?.contains(next))
          onDismiss(false);
      }}
    >
      {children}
    </section>
  );
}

function Launcher({ apps, onLaunch }: { apps: DesktopApp[]; onLaunch: (app: DesktopApp) => void }) {
  // Follow the icon order the user arranged on the desktop.
  const { order } = useDesktopOrder(apps.map((app) => app.id));
  const [query, setQuery] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  const retiredFocus = useRef<HTMLButtonElement | null>(null);
  const tileRef = useCallback((tile: HTMLButtonElement | null) => {
    if (!tile) return;
    return () => {
      if (document.activeElement === tile) retiredFocus.current = tile;
    };
  }, []);
  const appsByID = new Map(apps.map((app) => [app.id, app]));
  const searching = query.trim() !== "";
  const ordered = order.map((id) => appsByID.get(id)).filter((app): app is DesktopApp => Boolean(app));
  const matches = searching ? searchApps(ordered, query) : ordered.filter((app) => !app.searchOnly);
  const available = matches.filter((app) => !app.disabled);
  const planned = matches.filter((app) => app.disabled);

  useEffect(() => {
    // Focus in a text field brings up the on-screen keyboard over the apps a tap opened the launcher to show.
    if (!lastPointerWasTouch()) search.current?.focus();
  }, []);

  // A catalogue refresh may remove the focused result without a blur event.
  // Restore keyboard navigation only if that exact tile lost focus by removal.
  useLayoutEffect(() => {
    const retired = retiredFocus.current;
    retiredFocus.current = null;
    if (retired && !retired.isConnected && document.activeElement === document.body) search.current?.focus();
  });

  const tiles = () => Array.from(grid.current?.querySelectorAll<HTMLButtonElement>(`.${styles.launcherTile}`) ?? []);
  const columns = () =>
    grid.current
      ? Math.max(1, getComputedStyle(grid.current).gridTemplateColumns.split(" ").filter(Boolean).length)
      : 4;
  const searchKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (composing(event.nativeEvent)) return;
    if (event.key === "Enter" && available[0]) {
      event.preventDefault();
      onLaunch(available[0]);
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      tiles()[0]?.focus();
    }
  };
  const gridKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const all = tiles();
    const index = all.indexOf(document.activeElement as HTMLButtonElement);
    if (index < 0) return;
    const step = {
      ArrowLeft: -1,
      ArrowRight: 1,
      ArrowUp: -columns(),
      ArrowDown: columns(),
      Home: -index,
      End: all.length - 1 - index,
    }[event.key];
    if (step === undefined) return;
    event.preventDefault();
    const target = index + step;
    if (target < 0) search.current?.focus();
    else all[Math.min(all.length - 1, target)]?.focus();
  };

  return (
    <>
      <label className={styles.launcherSearch}>
        <Search aria-hidden="true" />
        <input
          ref={search}
          type="search"
          aria-label="搜索应用"
          placeholder="搜索应用"
          autoComplete="off"
          spellCheck={false}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={searchKey}
        />
      </label>
      <div className={styles.launcherBody}>
        {available.length > 0 && (
          <>
            <h2 className={styles.launcherHeading}>
              {searching ? "搜索结果" : "应用"}
              <small>{available.length}</small>
            </h2>
            <div ref={grid} className={styles.launcherGrid} onKeyDown={gridKey}>
              {available.map((app, index) => (
                <button
                  key={app.id}
                  ref={tileRef}
                  className={`${styles.launcherTile} ${app.active ? styles.running : ""} ${app.unavailable ? styles.unavailable : ""} ${searching && index === 0 ? styles.suggested : ""}`}
                  aria-label={app.ariaLabel}
                  onClick={(event) => {
                    ignoreRestOfClicks(event);
                    onLaunch(app);
                  }}
                >
                  <span className={`${styles.launcherIcon} ${styles[`icon-${app.tone}`] ?? ""}`} aria-hidden="true">
                    {app.icon}
                  </span>
                  <span className={styles.launcherLabel}>{app.label}</span>
                  {app.note && <small className={styles.launcherNote}>{app.note}</small>}
                </button>
              ))}
            </div>
          </>
        )}
        {planned.length > 0 && (
          <>
            <h2 className={styles.launcherHeading}>规划中</h2>
            <ul className={styles.launcherPlanned} aria-label="规划中的应用">
              {planned.map((app) => (
                <li key={app.id}>
                  <span className={`${styles.launcherIcon} ${styles[`icon-${app.tone}`] ?? ""}`} aria-hidden="true">
                    {app.icon}
                  </span>
                  {app.label}
                </li>
              ))}
            </ul>
          </>
        )}
        {!matches.length && (
          <p className={styles.launcherEmpty} role="status">
            没有名为“{query.trim()}”的应用
          </p>
        )}
      </div>
      <footer className={styles.launcherFooter} aria-hidden="true">
        <span>
          <kbd>↑</kbd>
          <kbd>↓</kbd>
          <kbd>←</kbd>
          <kbd>→</kbd>选择
        </span>
        <span>
          <kbd>Enter</kbd>打开
        </span>
        <span>
          <kbd>Esc</kbd>关闭
        </span>
      </footer>
    </>
  );
}

function AccountMenu({
  user,
  roleLabel,
  session,
  onAccount,
  onLogout,
}: {
  user: User;
  roleLabel: string;
  session: SessionDescription;
  onAccount: () => void;
  onLogout: () => void;
}) {
  const menu = useRef<HTMLDivElement>(null);
  useEffect(() => {
    menu.current?.querySelector<HTMLButtonElement>("[role=menuitem]")?.focus();
  }, []);
  const moveFocus = (event: KeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(menu.current?.querySelectorAll<HTMLButtonElement>("[role=menuitem]") ?? []);
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    const next = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: items.length - 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    items[(next + items.length) % items.length]?.focus();
  };

  return (
    <>
      <div className={styles.accountCard}>
        <PersonAvatar who={user} className={styles.accountFace} />
        <div className={styles.accountWho}>
          <strong>{displayName(user)}</strong>
          <span className={styles.accountMeta}>
            <span className={styles.accountRole}>{roleLabel}</span>
            {user.nickname && <span className={styles.accountUsername}>{user.username}</span>}
          </span>
        </div>
      </div>
      <p className={styles.accountSession}>
        {session.localConsole ? <Monitor aria-hidden="true" /> : <Clock3 aria-hidden="true" />}
        {session.text}
      </p>
      <div ref={menu} className={styles.accountMenu} role="menu" aria-label="账号操作" onKeyDown={moveFocus}>
        <button role="menuitem" className={styles.accountItem} onClick={onAccount}>
          <UserRound aria-hidden="true" />
          我的账号<small>头像、昵称与密码</small>
        </button>
        <div className={styles.accountSeparator} role="separator" />
        <button role="menuitem" className={`${styles.accountItem} ${styles.danger}`} onClick={onLogout}>
          <LogOut aria-hidden="true" />
          退出登录
        </button>
      </div>
    </>
  );
}

interface SessionDescription {
  localConsole: boolean;
  text: string;
}

// Local console sessions are stored with a far-future expiry and last until
// sign-out; browser sessions expire after 12 hours.
export function describeSession(expiresAt: string, now = new Date()): SessionDescription {
  const expiry = new Date(expiresAt);
  if (Number.isNaN(expiry.getTime())) return { localConsole: false, text: "浏览器会话" };
  if (expiry.getUTCFullYear() >= 9999) return { localConsole: true, text: "本机屏幕 · 退出前保持登录" };
  const day = expiry.toDateString() === now.toDateString() ? "今天" : calendarDate(expiry, now);
  const time = formatClock(expiry);
  return { localConsole: false, text: `浏览器登录 · 有效至 ${day} ${time}` };
}
