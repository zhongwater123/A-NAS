import { Suspense, useEffect, useState } from "react";
import { ErrorBoundary } from "react-error-boundary";

import { watchSession } from "../api/client";
import type { Notification } from "../api.generated";
import { lazyCode } from "../ui/lazyCode";
import styles from "./desktop.module.css";
import { pendingNotices } from "./notices";

// The dialog and its acknowledgement are rare; they download with the first
// notice instead of with every desktop (web/.size-limit.js).
const AccountNotices = lazyCode(() => import("./AccountNotices").then((module) => module.AccountNotices));

// NotificationCenter shows what administrators did to the account since the
// user last acknowledged it: viewing the private space or resetting the password.
// Runs of VNAS's scheduled tasks are toasts of their own (TaskToasts).
export function NotificationCenter() {
  const [sameSession] = useState(watchSession);
  const [notices, setNotices] = useState<Notification[]>();
  useEffect(() => {
    const initial = new AbortController();
    void pendingNotices(initial.signal)
      .then((list) => {
        const items = list.filter((item) => item.kind !== "assistant_task");
        if (!initial.signal.aborted && sameSession() && items.length) setNotices(items);
      })
      .catch(() => undefined);
    return () => initial.abort();
  }, [sameSession]);
  if (!notices) return null;
  return (
    <ErrorBoundary
      fallback={
        <div className={styles.noticeFallback}>
          <div className={styles.noticeCard} role="alert">
            无法打开账号通知。通知没有被确认。
            <button type="button" onClick={() => window.location.reload()}>
              刷新页面
            </button>
          </div>
        </div>
      }
    >
      <Suspense
        fallback={
          <div className={styles.noticeFallback}>
            <p className={styles.noticeCard} role="status">
              正在打开账号通知…
            </p>
          </div>
        }
      >
        <AccountNotices initial={notices} sameSession={sameSession} />
      </Suspense>
    </ErrorBoundary>
  );
}
