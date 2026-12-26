// A notice a feature leaves on the desktop, under the status bar: what needs
// the member, a line each, and a way into the feature's window. It hides
// itself after a while unless the pointer or the focus is on it. 家庭中心,
// 剪辑中心 and 待办 show theirs with it; the desktop stacks the notices one
// under another, and each feature sets its colours through the --desk-notice-*
// variables of a class of its own.
import { ChevronRight, X } from "lucide-react";
import { type ReactNode, useEffect, useEffectEvent, useState } from "react";

import styles from "./deskNotice.module.css";

const HIDE_MS = 15_000;

// A line is a sentence, or a thing kept to one line with a short note after
// it, such as a to-do and when it is due.
export type DeskNoticeLine = string | { key: string; text: string; note?: string };

type DeskNoticeProps = {
  // label names the notice for assistive technology; source is the feature, as the notice shows it.
  label: string;
  source: string;
  icon: ReactNode;
  lines: DeskNoticeLine[];
  // more says, under the lines, what the notice leaves out, such as "另有 2 件".
  more?: string;
  // action is the feature's own button beside 去看看, such as 知道了; the notice stays until the feature takes it away.
  action?: { label: string; onClick: () => void };
  // onOpen opens the feature's window, after onDismiss; onDismiss also runs when the notice hides
  // itself, unless onHide is given: then that runs instead, for a feature that tells its server only
  // what someone closed or followed, not what showed on a screen nobody was looking at.
  onOpen: () => void;
  onDismiss: () => void;
  onHide?: () => void;
  className?: string;
};

export function DeskNotice(props: DeskNoticeProps) {
  // A fresh notice must not inherit the pointer/focus state of a removed one.
  return props.lines.length ? <NoticeBody {...props} /> : null;
}

function NoticeBody({
  label,
  source,
  icon,
  lines,
  more,
  action,
  onOpen,
  onDismiss,
  onHide,
  className,
}: DeskNoticeProps) {
  const [pointed, setPointed] = useState(false);
  const [focused, setFocused] = useState(false);
  const held = pointed || focused;
  const dismiss = useEffectEvent(onHide ?? onDismiss);
  // The desktop re-renders the notice every few seconds as it polls; the
  // timer starts over only when what the notice says changes or it is let go.
  const says = JSON.stringify([
    source,
    lines.map((line) => (typeof line === "string" ? [line, ""] : [line.text, line.note ?? ""])),
    more ?? "",
    action?.label ?? null,
  ]);

  useEffect(() => {
    if (held) return;
    const timer = window.setTimeout(dismiss, HIDE_MS);
    return () => window.clearTimeout(timer);
  }, [says, held]);

  return (
    // Pointing at the notice or focusing it keeps it up.
    <div
      className={`${styles.deskNotice} ${className ?? ""}`}
      data-vnas-overlay=""
      onPointerEnter={() => setPointed(true)}
      onPointerLeave={() => setPointed(false)}
      onFocus={() => setFocused(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
      }}
    >
      <section className={styles.deskNoticeToast} role="status" aria-label={label}>
        <span className={styles.deskNoticeMark} aria-hidden="true">
          {icon}
        </span>
        <div className={styles.deskNoticeCopy}>
          <small>{source}</small>
          {lines.map((line) =>
            typeof line === "string" ? (
              <strong key={line}>{line}</strong>
            ) : (
              <span key={line.key} className={styles.deskNoticeRow}>
                <strong>{line.text}</strong>
                {line.note && <span>{line.note}</span>}
              </span>
            ),
          )}
          {more && <p className={styles.deskNoticeMore}>{more}</p>}
          <div className={styles.deskNoticeActions}>
            {action && (
              <button type="button" className={styles.deskNoticeAction} onClick={action.onClick}>
                {action.label}
              </button>
            )}
            <button
              type="button"
              className={styles.deskNoticeOpen}
              onClick={() => {
                onDismiss();
                onOpen();
              }}
            >
              去看看
              <ChevronRight />
            </button>
          </div>
        </div>
        <button type="button" className={styles.deskNoticeClose} aria-label="关闭" onClick={onDismiss}>
          <X />
        </button>
      </section>
    </div>
  );
}
