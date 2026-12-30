// The member's unread results of scheduled tasks: the account's assistant_task
// notifications, at most one per task. The desktop's toasts and the VNAS window
// share them; reading a run anywhere clears its task's notice on every device.
import { useSyncExternalStore } from "react";

import type { Notification } from "../api.generated";
import { acknowledgeNotification, listNotifications } from "../desktop/api";

let notices: Notification[] = [];
// Whether notices holds what the service listed, as against nothing read yet.
let loaded = false;
// Counts the accounts the page has shown: a list asked for by the last one is
// not the next one's.
let account = 0;
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((listener) => listener());

export async function loadTaskNotices(): Promise<void> {
  const asked = account;
  try {
    const list = await listNotifications();
    if (asked !== account) return;
    notices = list.filter((item) => item.kind === "assistant_task" && item.task);
    loaded = true;
    changed();
  } catch {
    // The next load tries again.
  }
}

export function readTaskNotice(id: string): void {
  if (!notices.some((item) => item.id === id)) return;
  notices = notices.filter((item) => item.id !== id);
  changed();
  void acknowledgeNotification(id).catch(() => undefined);
}

/** A run of the task was read: its task's notice goes. */
export function readTaskNotices(taskId: string): void {
  for (const item of notices.filter((notice) => notice.task?.taskId === taskId)) readTaskNotice(item.id);
}

/** The task a run's conversation belongs to (cron_<task>_<time>). */
export function taskOfRun(sessionId: string): string | undefined {
  return /^cron_([0-9a-f]{12})_/.exec(sessionId)?.[1];
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export const useTaskNotices = () => useSyncExternalStore(subscribe, () => notices);

/** Nothing listed yet: another account's desktop follows. */
export function resetTaskNotices(): void {
  account += 1;
  notices = [];
  loaded = false;
  changed();
}

/** The notices as last listed, for a decision taken right after loadTaskNotices. */
export const currentTaskNotices = (): readonly Notification[] => notices;

/** Whether the notices have been listed once: until then, no notices says nothing about what there is. */
export const taskNoticesLoaded = () => loaded;
