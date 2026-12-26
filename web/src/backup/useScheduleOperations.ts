import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";

import { currentSessionEpoch, watchSession } from "../api/client";
import type { Space } from "../api.generated";
import { spaceLabel } from "../lib/spaces";
import type { Toast } from "../ui/workspace";
import {
  messageOf,
  type ScheduleSettings,
  type SnapshotSchedule,
  saveSchedule,
  scheduleSaveUnconfirmed,
  statedReason,
} from "./api";
import { describeSchedule } from "./format";

type Operation = {
  editor: object;
  signedIn: () => boolean;
  status: "writing" | "unknown";
  reason?: string;
  checking?: boolean;
};
const none: ReadonlyMap<string, Operation> = new Map();

// The window owns whole-settings writes, not the card that initiated them.
// This ledger tracks only outstanding operations; Query still owns all data.
export function useScheduleOperations(
  userId: string,
  setSchedule: (value: SnapshotSchedule) => void,
  checkSchedule: (spaceId: string) => Promise<boolean>,
  toast: (message: string, tone?: Toast["tone"]) => void,
) {
  const owner = useRef<object | null>(null);
  const operations = useRef(new Map<string, Operation>());
  const [visible, setVisible] = useState<{ userId: string; pending: ReadonlyMap<string, Operation> }>();
  const [visibleUser, setVisibleUser] = useState(userId);
  if (visibleUser !== userId) {
    setVisibleUser(userId);
    setVisible(undefined);
  }
  useLayoutEffect(() => {
    const current = operations.current;
    owner.current = {};
    return () => {
      owner.current = null;
      current.clear();
    };
  }, [userId]);
  const publish = useCallback(() => setVisible({ userId, pending: new Map(operations.current) }), [userId]);

  const write = useCallback(
    async (space: Space, settings: ScheduleSettings, editor: object) => {
      const mountedOwner = owner.current;
      const id = space.id;
      if (!mountedOwner || operations.current.get(id)?.signedIn()) return;
      const signedIn = watchSession();
      const epoch = currentSessionEpoch();
      const operation: Operation = {
        editor,
        signedIn: () => signedIn() && currentSessionEpoch() === epoch,
        status: "writing",
      };
      operations.current.set(id, operation);
      publish();
      const owns = () => mountedOwner === owner.current && operations.current.get(id) === operation;
      try {
        const next = await saveSchedule(id, settings);
        if (!owns() || !operation.signedIn()) return;
        setSchedule(next);
        toast(
          next.enabled
            ? `${spaceLabel(space)}将${describeSchedule(next)}拍摄快照`
            : `已关闭${spaceLabel(space)}的定时快照`,
        );
        return next;
      } catch (error) {
        if (!owns() || !operation.signedIn()) return;
        if (scheduleSaveUnconfirmed(error)) {
          operations.current.set(id, { ...operation, status: "unknown", reason: statedReason(error) });
          publish();
        } else toast(messageOf(error), "error");
      } finally {
        if (owns()) {
          operations.current.delete(id);
          publish();
        }
      }
    },
    [publish, setSchedule, toast],
  );

  const verify = useCallback(
    async (id: string) => {
      const mountedOwner = owner.current;
      const operation = operations.current.get(id);
      if (!mountedOwner || !operation?.signedIn() || operation.status !== "unknown" || operation.checking) return;
      const checking = { ...operation, checking: true };
      operations.current.set(id, checking);
      publish();
      const owns = () => mountedOwner === owner.current && operations.current.get(id) === checking;
      let checked = false;
      try {
        checked = await checkSchedule(id);
      } catch (error) {
        if (owns() && operation.signedIn()) toast(messageOf(error), "error");
      } finally {
        if (owns()) {
          if (checked || !operation.signedIn()) operations.current.delete(id);
          else operations.current.set(id, operation);
          publish();
        }
      }
    },
    [checkSchedule, publish, toast],
  );

  const pending = visible?.userId === userId ? visible.pending : none;
  return useMemo(() => ({ pending, write, verify }), [pending, write, verify]);
}
