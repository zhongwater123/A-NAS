import { useCallback, useEffect, useId, useRef, useState } from "react";

import { APIError, client, failure } from "../api/client";
import type { Notification } from "../api.generated";
import { fullName, type People, usePeople } from "../people/people";
import { BlockingAlert } from "../ui/BlockingAlert";
import styles from "./desktop.module.css";
import { pendingNotices } from "./notices";

type Phase = "unread" | "confirming" | "uncertain" | "checking" | "check-failed" | "checked" | "deferred";
type Inbox = { items: Notification[]; phase: Phase };
type Attempt = { controller: AbortController; timer: number };
const empty: Inbox = { items: [], phase: "unread" };
// As with App Center reads, do not make a desktop user wait for the
// browser's own connection timeout. A timed-out POST has an unknown outcome.
const waitLimit = 30_000;

async function confirmNotice(id: string, signal: AbortSignal): Promise<void> {
  const { error, response } = await client.POST("/api/v1/notifications/{notificationId}/acknowledge", {
    params: { path: { notificationId: id } },
    signal,
    redirect: "error",
  });
  if (response.status === 204) return;
  if (!response.ok) throw failure(response.status, error);
  throw new APIError(response.status, "malformed_response");
}

const expired = (error: unknown): boolean => error instanceof APIError && error.status === 401;

// AccountNotices is the dialog NotificationCenter opens for the notices it
// read: acknowledging them and checking an unconfirmed acknowledgement. It
// downloads only when there is a notice to show.
export function AccountNotices({ initial, sameSession }: { initial: Notification[]; sameSession: () => boolean }) {
  const people = usePeople();
  const [shown, setShown] = useState<Inbox>(() => ({ items: initial, phase: "unread" }));
  // Keep event permission in sync even before React commits the disabled
  // button, so two quick clicks cannot post two batches.
  const inbox = useRef(shown);
  const pending = useRef<Attempt>(undefined);
  const statusId = useId();
  const publish = useCallback((next: Inbox) => {
    inbox.current = next;
    setShown(next);
  }, []);
  const cancel = useCallback(() => {
    const current = pending.current;
    pending.current = undefined;
    if (!current) return;
    window.clearTimeout(current.timer);
    current.controller.abort();
  }, []);

  useEffect(() => cancel, [cancel]);

  const visible = shown.phase !== "deferred" && shown.items.length > 0;
  const sessionActive = () => {
    if (sameSession()) return true;
    cancel();
    publish(empty);
    return false;
  };
  const owns = (attempt: Attempt) => pending.current === attempt && sessionActive();
  const finish = (attempt: Attempt, next: Inbox) => {
    if (!owns(attempt)) return;
    cancel();
    publish(next);
  };
  const start = (phase: "confirming" | "checking"): Attempt | undefined => {
    if (pending.current || !sessionActive()) return;
    const controller = new AbortController();
    const attempt: Attempt = {
      controller,
      timer: window.setTimeout(() => {
        finish(attempt, { ...inbox.current, phase: phase === "confirming" ? "uncertain" : "check-failed" });
      }, waitLimit),
    };
    pending.current = attempt;
    publish({ ...inbox.current, phase });
    return attempt;
  };

  const acknowledge = () => {
    const { items, phase } = inbox.current;
    if (!items.length || (phase !== "unread" && phase !== "checked")) return;
    const attempt = start("confirming");
    if (!attempt) return;
    void Promise.allSettled(
      items.map((item) =>
        confirmNotice(item.id, attempt.controller.signal).then(
          () => {
            if (!owns(attempt)) return;
            const current = inbox.current;
            publish({ ...current, items: current.items.filter((notice) => notice.id !== item.id) });
          },
          (error: unknown) => {
            if (expired(error)) finish(attempt, empty);
          },
        ),
      ),
    ).then(() => {
      const { items: remaining } = inbox.current;
      finish(attempt, { items: remaining, phase: remaining.length ? "uncertain" : "unread" });
    });
  };

  const check = () => {
    const { phase } = inbox.current;
    if (phase !== "uncertain" && phase !== "check-failed") return;
    const attempt = start("checking");
    if (!attempt) return;
    void pendingNotices(attempt.controller.signal).then(
      (list) => {
        if (!owns(attempt)) return;
        const latest = new Map(list.map((item) => [item.id, item.kind]));
        const items = inbox.current.items.filter((item) => latest.has(item.id));
        // A different notice under an old ID is not proof about this batch.
        if (items.some((item) => latest.get(item.id) !== item.kind)) {
          finish(attempt, { ...inbox.current, phase: "check-failed" });
          return;
        }
        // Don't add newly arrived notices, or resurrect confirmed ones. An
        // absent notice is no longer pending, not proof this POST worked.
        finish(attempt, { items, phase: "checked" });
      },
      (error: unknown) => finish(attempt, expired(error) ? empty : { ...inbox.current, phase: "check-failed" }),
    );
  };
  const defer = () => {
    if (inbox.current.phase === "unread" || inbox.current.phase === "deferred") return;
    cancel();
    publish({ ...inbox.current, phase: "deferred" });
  };

  const { items, phase } = shown;
  const confirming = phase === "confirming";
  const checking = phase === "checking";
  const canCheck = phase === "uncertain" || phase === "check-failed";
  const busy = confirming || checking;
  const message =
    phase === "confirming"
      ? "正在确认账号通知…"
      : phase === "uncertain"
        ? "未能核实这些通知的确认结果，请先检查服务器上的待确认状态。"
        : phase === "checking"
          ? "正在检查待确认的通知…"
          : phase === "check-failed"
            ? "未能读取最新状态，通知仍保留在这里。"
            : phase === "checked"
              ? "这些通知仍待确认。"
              : undefined;
  return (
    <BlockingAlert
      open={visible}
      title="账号通知"
      descriptionId={message ? statusId : undefined}
      layerClassName={styles.noticeLayer}
      cardClassName={styles.noticeCard}
      leading={<p className={styles.sectionLabel}>ACCOUNT NOTICE</p>}
      returnFallback={(anchor) =>
        anchor?.closest(`.${styles.desktopShell}`)?.querySelector<HTMLElement>(`.${styles.systemRail} button`)
      }
      mayRestoreFocus={sameSession}
    >
      <ul>
        {items.map((item) => (
          <li key={item.id}>{describeNotification(item, people)}</li>
        ))}
      </ul>
      {message && (
        <p id={statusId} role="status" className={styles.noticeHint}>
          {message}
        </p>
      )}
      <div className={styles.noticeActions}>
        <button
          type="button"
          className="primary"
          aria-disabled={busy || undefined}
          onClick={canCheck || checking ? check : acknowledge}
        >
          {confirming
            ? "确认中…"
            : checking
              ? "检查中…"
              : canCheck
                ? "检查通知"
                : phase === "checked"
                  ? "确认剩余通知"
                  : "知道了"}
        </button>
        {phase !== "unread" && (
          <button type="button" onClick={defer}>
            稍后处理
          </button>
        )}
      </div>
      {phase !== "unread" && (
        <p className={styles.noticeHint}>稍后处理只关闭本次提醒。刷新页面或重新登录时，仍待确认的通知会再显示。</p>
      )}
    </BlockingAlert>
  );
}

function describeNotification(item: Notification, people: People): string {
  const when = new Date(item.createdAt).toLocaleString("zh-CN");
  // What an administrator did names them with the account name too.
  const actor = fullName(people.byUsername(item.actorUsername) ?? { username: item.actorUsername });
  if (item.kind === "admin_viewing" || item.kind === "admin_library_viewing") {
    const what = item.kind === "admin_library_viewing" ? "私有图库" : "个人空间";
    const until = item.expiresAt ? `，${new Date(item.expiresAt).toLocaleString("zh-CN")} 自动结束` : "";
    return `管理员 ${actor} 于 ${when} 开启了对你${what}的只读查看${until}。原因：${item.reason ?? "未填写"}`;
  }
  if (item.kind === "account_deleted") {
    // The deleted account is gone from the directory; its name is what is left.
    const where = [
      item.folder ? `文件在你个人空间的“${item.folder}”文件夹` : "",
      item.album ? `照片在你私有图库的“${item.album}”相册` : "",
    ].filter(Boolean);
    return `账号 ${item.actorUsername} 已于 ${when} 删除。${where.join("，")}。`;
  }
  return `管理员 ${actor} 于 ${when} 重置了你的密码。`;
}
