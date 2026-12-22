import {
  Activity,
  Bot,
  ChevronRight,
  CircleFadingArrowUp,
  EyeOff,
  Globe,
  HardDrive,
  LayoutDashboard,
  type LucideIcon,
  Palette,
  ScrollText,
  Search,
  SquareTerminal,
  Tablet,
  UsersRound,
  Wifi,
  X,
} from "lucide-react";
import {
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import type { Session, User } from "../api.generated";
import { readCloakStatus } from "../cloak/api";
import type { HostStateView } from "../desktop/useHostState";
import type { PinyinMatch } from "../music/library";
import { loadPinyin } from "../music/pinyin";
import { displayName } from "../people/people";
import { hasNewVersion, useSystemUpdate, waitsForRestart } from "../systemupdate/status";
import { useToasts } from "../ui/feedback";
import { useWindowShown } from "../ui/useWindowShown";
import { AccountSection } from "./AccountSection";
import { AssistantSection } from "./AssistantSection";
import { CloakSection } from "./CloakSection";
import { EinkSection } from "./EinkSection";
import { roleLabel } from "./labels";
import { type LogsPreset, LogsSection } from "./logs/LogsSection";
import { NetworkSection } from "./NetworkSection";
import { OverviewSection } from "./OverviewSection";
import { PersonalizationSection } from "./PersonalizationSection";
import { Avatar, type SettingsKit, SettingsKitContext } from "./parts";
import { StorageSection } from "./StorageSection";
import { SystemUpdateSection } from "./SystemUpdateSection";
import { type SearchEntry, searchEntries, searchSettings } from "./search";
// After the sections' stylesheets, which these rules follow.
import styles from "./settings.module.css";
import { useStoragePlan } from "./storagePlan";
import type { StoragePlanSlot } from "./storagePlanSlot";
import { TerminalSection } from "./TerminalSection";
import { TaskManagerSection } from "./taskmanager/TaskManagerSection";
import type { SessionStatus } from "./terminal";
import { UsersSection } from "./UsersSection";
import { useVolumes } from "./useVolumes";
import { WebSearchSection } from "./WebSearchSection";

export type SettingsSection =
  | "account"
  | "overview"
  | "storage"
  | "network"
  | "system-update"
  | "personalization"
  | "users"
  | "logs"
  | "terminal"
  | "task-manager"
  | "web-search"
  | "eink"
  | "assistant"
  | "cloak";

interface SectionLink {
  id: SettingsSection;
  label: string;
  icon: LucideIcon;
  adminOnly?: boolean;
  // cloak shows only while the device has the cloak on (ANAS_CLOAK_ENABLED).
  cloak?: boolean;
}

// The sidebar's sections, in groups: the device, the household, diagnostics.
const sectionGroups: SectionLink[][] = [
  [
    { id: "overview", label: "概览", icon: LayoutDashboard },
    { id: "storage", label: "存储", icon: HardDrive },
    { id: "network", label: "网络", icon: Wifi, adminOnly: true },
    { id: "system-update", label: "系统更新", icon: CircleFadingArrowUp, adminOnly: true },
    { id: "task-manager", label: "任务管理器", icon: Activity },
  ],
  [
    { id: "users", label: "用户与权限", icon: UsersRound, adminOnly: true },
    { id: "personalization", label: "个性化", icon: Palette, adminOnly: true },
    { id: "web-search", label: "网页搜索", icon: Globe, adminOnly: true },
    { id: "eink", label: "墨水屏", icon: Tablet, adminOnly: true },
    { id: "assistant", label: "VNAS", icon: Bot, adminOnly: true },
    { id: "cloak", label: "隐形斗篷", icon: EyeOff, cloak: true },
  ],
  [
    { id: "logs", label: "日志", icon: ScrollText },
    { id: "terminal", label: "终端", icon: SquareTerminal, adminOnly: true },
  ],
];

const sectionLinks = sectionGroups.flat();
const sectionLabel = (section: SettingsSection) =>
  section === "account" ? "我的账号" : (sectionLinks.find((link) => link.id === section)?.label ?? "");

// A row the search led to: found again after the section has rendered it. A
// new object for each request, so the same row asked for again is found again.
interface Target {
  anchor: string;
}

export function SettingsPanel({
  session,
  host,
  section,
  onSectionChange,
  intent,
  onIntentHandled,
  storagePlan,
  onUserChange,
  onLogout,
  onAssistantKeyChange,
}: {
  session: Session;
  host: HostStateView;
  section: SettingsSection;
  onSectionChange: (section: SettingsSection) => void;
  // A row the desktop asks to bring into view, in the section it set (apps.tsx WindowIntentPayloads).
  intent?: { anchor: string };
  onIntentHandled?: (handled: { anchor: string }) => void;
  storagePlan: StoragePlanSlot;
  // onUserChange receives the account after its owner changed the nickname or avatar.
  onUserChange: (user: User) => void;
  onLogout: () => void;
  // onAssistantKeyChange tells the desktop that VNAS was turned on or off for everyone.
  onAssistantKeyChange?: () => void;
}) {
  const { user } = session;
  const isAdmin = user.role === "admin";
  const current = !isAdmin && sectionLinks.some((link) => link.id === section && link.adminOnly) ? "overview" : section;
  // 隐形斗篷 is listed only while the device answers its status (docs/architecture/cloak.md).
  const [cloakOn, setCloakOn] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    readCloakStatus(controller.signal)
      .then((status) => !controller.signal.aborted && setCloakOn(status !== null))
      .catch(() => undefined);
    return () => controller.abort();
  }, []);
  // 用户与权限 can open My account with its password dialog showing; the
  // request is used up once the dialog is shown.
  const [passwordRequested, setPasswordRequested] = useState(false);
  // "登录记录" in My account opens the logs on sign-ins.
  const [logsPreset, setLogsPreset] = useState<LogsPreset>();
  const planFlow = useStoragePlan(storagePlan);
  // A new version is marked in the sidebar and listed in the overview.
  const { status, error: updateReadError } = useSystemUpdate(isAdmin);
  const update = updateReadError !== undefined && hasNewVersion(status) ? undefined : status;
  // Once opened, the terminal stays mounted while other sections are shown,
  // so its shell runs until the settings window closes.
  const [terminalOpened, setTerminalOpened] = useState(current === "terminal");
  const [terminalStatus, setTerminalStatus] = useState<SessionStatus>();
  if (current === "terminal" && !terminalOpened) setTerminalOpened(true);

  // A narrow window shows one pane at a time: the section list, or a section
  // with a way back. A section opened from outside shows the section.
  const [pane, setPane] = useState<"sections" | "page">("page");
  const [seenSection, setSeenSection] = useState(section);
  if (section !== seenSection) {
    setSeenSection(section);
    setPane("page");
  }
  const go = (next: SettingsSection) => {
    onSectionChange(next);
    setPane("page");
  };
  // The logs can open on one category, such as sign-ins from My account.
  const openLogs = (category: LogsPreset["category"]) => {
    setLogsPreset({ category, id: Date.now() });
    go("logs");
  };

  const shell = useRef<HTMLDivElement>(null);
  const main = useRef<HTMLDivElement>(null);
  const shown = useWindowShown(shell);
  const [pageShown, setPageShown] = useState(false);
  useLayoutEffect(() => {
    const page = main.current;
    // The CSS container query alone decides when "sections" hides the page.
    // Forget the measurement while minimized: a resize of a hidden window
    // may not report a size before the window is shown again.
    const measure = () => setPageShown(Boolean(shown && page && getComputedStyle(page).display !== "none"));
    measure();
    if (!shown || !page || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(page);
    return () => observer.disconnect();
  }, [pane, shown]);
  const volumes = useVolumes(
    planFlow.plan,
    session,
    shown && pageShown && (current === "overview" || current === "storage"),
  );
  const { toast, element: toasts } = useToasts();
  const kit = useMemo<SettingsKit>(
    () => ({ container: shell, toast, showSections: () => setPane("sections") }),
    [toast],
  );

  // Each section starts at its top.
  useEffect(() => {
    if (!main.current) return;
    main.current.scrollTop = 0;
    main.current.removeAttribute("data-scrolled");
  }, [current]);

  // The search leads to a row: wait for the section to render it, bring it
  // into view and mark it for a moment.
  const [target, setTarget] = useState<Target>();
  useEffect(() => {
    if (!target) return;
    let tries = 0;
    let marked: Element | null = null;
    let clear = 0;
    const find = window.setInterval(() => {
      const found = main.current?.querySelector(`[data-setting="${target.anchor}"]`);
      if (!found && ++tries < 20) return;
      window.clearInterval(find);
      if (!found) return;
      marked = found;
      // Scrolls the page alone: scrollIntoView would also move the desktop behind the window.
      const view = main.current?.getBoundingClientRect();
      const box = found.getBoundingClientRect();
      if (view)
        main.current?.scrollBy({ top: box.top - view.top - (view.height - box.height) / 2, behavior: "smooth" });
      found.setAttribute("data-found", "");
      clear = window.setTimeout(() => found.removeAttribute("data-found"), 2000);
    }, 80);
    return () => {
      window.clearInterval(find);
      window.clearTimeout(clear);
      marked?.removeAttribute("data-found");
    };
  }, [target]);

  // The desktop asks for a row the same way (the companion's dot: the system health in 概览), in the section
  // it set: found though the section shows already, and handed back once taken.
  const [intentBefore, setIntentBefore] = useState<typeof intent>();
  if (intentBefore !== intent) {
    setIntentBefore(intent);
    if (intent) {
      setPane("page");
      setTarget({ anchor: intent.anchor });
    }
  }
  const intentHandled = useEffectEvent((handled: { anchor: string }) => onIntentHandled?.(handled));
  useEffect(() => {
    if (intent) intentHandled(intent);
  }, [intent]);

  const open = (entry: SearchEntry) => {
    go(entry.section);
    if (entry.anchor) setTarget({ anchor: entry.anchor });
  };

  const links = sectionGroups
    .map((group) => group.filter((link) => (isAdmin || !link.adminOnly) && (cloakOn || !link.cloak)))
    .filter((group) => group.length > 0);

  return (
    <SettingsKitContext value={kit}>
      <div className={styles.setShell} ref={shell} data-pane={pane}>
        <div className={styles.setSide}>
          <SettingsSearch isAdmin={isAdmin} onOpen={open}>
            <SectionNav
              user={user}
              groups={links}
              current={current}
              terminalRunning={current !== "terminal" && terminalStatus?.state === "connected"}
              updateMark={hasNewVersion(update) ? "有新版本" : waitsForRestart(update) ? "等待重启" : undefined}
              onGo={go}
            />
          </SettingsSearch>
        </div>
        <div
          className={`${styles.setMain} ${current === "terminal" ? styles.fill : ""}`}
          data-settings-main=""
          ref={main}
          onScroll={(event) => event.currentTarget.toggleAttribute("data-scrolled", event.currentTarget.scrollTop > 6)}
        >
          {current !== "terminal" && (
            <div
              key={current}
              className={`${styles.setPage} ${current === "task-manager" ? styles.taskManagerPage : current === "logs" ? styles.wide : ""}`}
            >
              {current === "account" && (
                <AccountSection
                  session={session}
                  openPassword={passwordRequested}
                  onPasswordShown={() => setPasswordRequested(false)}
                  onUserChange={onUserChange}
                  onLogout={onLogout}
                  onShowSignIns={() => openLogs("session")}
                />
              )}
              {current === "overview" && (
                <OverviewSection
                  host={host}
                  volumes={volumes}
                  isAdmin={isAdmin}
                  update={update}
                  onOpenStorage={() => go("storage")}
                  onOpenUpdate={() => go("system-update")}
                />
              )}
              {current === "storage" && (
                <StorageSection host={host} volumes={volumes} isAdmin={isAdmin} flow={planFlow} />
              )}
              {current === "system-update" && <SystemUpdateSection onOpenLogs={() => openLogs("system")} />}
              {current === "personalization" && <PersonalizationSection />}
              {current === "web-search" && <WebSearchSection />}
              {current === "eink" && <EinkSection />}
              {current === "network" && <NetworkSection />}
              {current === "assistant" && <AssistantSection onKeyChange={onAssistantKeyChange} />}
              {current === "cloak" && <CloakSection />}
              {current === "users" && (
                <UsersSection
                  currentUser={user}
                  onChangeOwnPassword={() => {
                    setPasswordRequested(true);
                    go("account");
                  }}
                />
              )}
              {current === "task-manager" && <TaskManagerSection />}
              {current === "logs" && <LogsSection session={session} preset={logsPreset} />}
            </div>
          )}
          {isAdmin && terminalOpened && (
            <TerminalSection
              username={user.username}
              hostname={host.snapshot?.system.hostname}
              active={current === "terminal"}
              onStatus={setTerminalStatus}
            />
          )}
        </div>
        {toasts}
      </div>
    </SettingsKitContext>
  );
}

// SectionNav is the sidebar's list: the account, then the sections in groups.
// One raised pill marks the current section and glides to the next one; it is
// placed from the current button's own box, so it follows whatever the list
// holds for this role.
function SectionNav({
  user,
  groups,
  current,
  terminalRunning,
  updateMark,
  onGo,
}: {
  user: User;
  groups: SectionLink[][];
  current: SettingsSection;
  terminalRunning: boolean;
  // updateMark says why 系统更新 wants a look: a new version, or one that waits for a restart.
  updateMark?: string;
  onGo: (section: SettingsSection) => void;
}) {
  const nav = useRef<HTMLElement>(null);
  const [pill, setPill] = useState<{ top: number; height: number }>();
  const count = groups.reduce((sum, group) => sum + group.length, 0);
  useLayoutEffect(() => {
    const active = nav.current?.querySelector<HTMLElement>('[aria-current="page"]');
    setPill(active ? { top: active.offsetTop, height: active.offsetHeight } : undefined);
  }, [current, count]);
  return (
    <nav className={styles.setNav} aria-label="设置分区" ref={nav}>
      {pill && (
        <span
          className={styles.setNavPill}
          style={{ height: pill.height, transform: `translateY(${pill.top}px)` }}
          aria-hidden="true"
        />
      )}
      <button
        className={`${styles.setNavAccount} ${current === "account" ? styles.active : ""}`}
        aria-label="我的账号"
        aria-current={current === "account" ? "page" : undefined}
        onClick={() => onGo("account")}
      >
        <Avatar who={user} size="lg" />
        <span>
          <strong>{displayName(user)}</strong>
          <small>{roleLabel(user.role)}</small>
        </span>
        <ChevronRight className={styles.setNavGo} aria-hidden="true" />
      </button>
      {groups.map((group) => (
        <div key={group[0].id} className={styles.setNavGroup}>
          {group.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              className={current === id ? styles.active : ""}
              aria-current={current === id ? "page" : undefined}
              onClick={() => onGo(id)}
            >
              <Icon className={styles.setNavIcon} aria-hidden="true" />
              <span>{label}</span>
              {id === "terminal" && terminalRunning && (
                <span className={styles.setNavLive} title="Shell 正在运行" aria-hidden="true" />
              )}
              {id === "system-update" && updateMark && (
                <span className={styles.setNavMark} title={updateMark}>
                  <span className="sr-only">{updateMark}</span>
                </span>
              )}
              <ChevronRight className={styles.setNavGo} aria-hidden="true" />
            </button>
          ))}
        </div>
      ))}
    </nav>
  );
}

// SettingsSearch is the field at the top of the sidebar. While it holds a
// query its results take the place of the section list (its children); the
// arrow keys move through them and Enter opens one.
function SettingsSearch({
  isAdmin,
  onOpen,
  children,
}: {
  isAdmin: boolean;
  onOpen: (entry: SearchEntry) => void;
  children: ReactNode;
}) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  // Pinyin matching loads the first time the field is used.
  const [pinyin, setPinyin] = useState<PinyinMatch>();
  const [wanted, setWanted] = useState(false);
  useEffect(() => {
    if (!wanted || pinyin) return;
    let live = true;
    loadPinyin().then(
      (match) => {
        if (live) setPinyin(() => match);
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [wanted, pinyin]);
  const entries = useMemo(() => searchEntries.filter((entry) => isAdmin || !entry.adminOnly), [isAdmin]);
  const results = useMemo(() => searchSettings(entries, query, sectionLabel, pinyin), [entries, query, pinyin]);
  const listID = useId();
  const searching = query.trim() !== "";
  const choose = (entry: SearchEntry) => {
    setQuery("");
    setActive(0);
    onOpen(entry);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape" && query) {
      event.stopPropagation();
      setQuery("");
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (results.length)
        setActive((value) => (value + (event.key === "ArrowDown" ? 1 : results.length - 1)) % results.length);
    } else if (event.key === "Enter" && results[active]) {
      event.preventDefault();
      choose(results[active]);
    }
  };
  return (
    <>
      <div className={styles.setSearch}>
        <Search aria-hidden="true" />
        <input
          type="text"
          role="combobox"
          aria-label="搜索设置"
          aria-expanded={searching}
          aria-controls={listID}
          aria-autocomplete="list"
          aria-activedescendant={searching && results[active] ? `${listID}-${active}` : undefined}
          placeholder="搜索"
          value={query}
          spellCheck={false}
          onFocus={() => setWanted(true)}
          onChange={(event) => {
            setQuery(event.target.value);
            setActive(0);
          }}
          onKeyDown={onKeyDown}
        />
        {query && (
          <button aria-label="清除搜索" onClick={() => setQuery("")}>
            <X />
          </button>
        )}
      </div>
      {searching ? (
        <div className={styles.setResults} id={listID} role="listbox" aria-label="搜索结果">
          {results.map((entry, index) => (
            <button
              key={`${entry.section}:${entry.title}`}
              id={`${listID}-${index}`}
              role="option"
              aria-selected={index === active}
              className={index === active ? styles.active : ""}
              onPointerMove={() => setActive(index)}
              onClick={() => choose(entry)}
            >
              <span>{entry.title}</span>
              <small>{sectionLabel(entry.section)}</small>
            </button>
          ))}
          {results.length === 0 && <p>没有找到“{query.trim()}”</p>}
        </div>
      ) : (
        children
      )}
    </>
  );
}
