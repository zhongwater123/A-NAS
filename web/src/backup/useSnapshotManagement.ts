import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";

import { APIError } from "../api/client";
import type { Toast } from "../ui/workspace";
import { deleteSnapshot, keepSnapshot, messageOf, type Snapshot, statedReason } from "./api";

type Action = "keep" | "delete";
type Target = Pick<Snapshot, "spaceId" | "id" | "name">;
type Pending = Target & {
  action: Action;
  status: "writing" | "confirmed" | "unknown";
  checking?: boolean;
  // Why the service said an operation of unknown result failed.
  reason?: string;
};

const none: Pending[] = [];

// A list shows a deletion by leaving the snapshot out, and a kept snapshot
// as manual; one that is gone has nothing left to keep.
function reflects({ action, id }: Pending, snapshots: Snapshot[]) {
  const snapshot = snapshots.find((item) => item.id === id);
  return !snapshot || (action === "keep" && snapshot.origin === "manual");
}

const keyOf = ({ spaceId, id }: Target) => JSON.stringify([spaceId, id]);

export function useSnapshotManagement(
  userId: string,
  read: (spaceId: string) => Promise<Snapshot[] | undefined>,
  toast: (message: string, tone?: Toast["tone"]) => void,
) {
  // This is an operation ledger, not a second cache of snapshot data.
  // Keep it above the detail view, which unmounts when a space read fails.
  const owner = useRef<object | null>(null);
  const operations = useRef(new Map<string, Pending>());
  const [visible, setVisible] = useState<{ userId: string; pending: Pending[] }>();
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

  const publish = useCallback(() => setVisible({ userId, pending: [...operations.current.values()] }), [userId]);

  const verify = useCallback(
    async (target: Target) => {
      const session = owner.current;
      const key = keyOf(target);
      const operation = operations.current.get(key);
      if (!session || !operation || operation.status === "writing" || operation.checking) return;
      const checking = { ...operation, checking: true };
      operations.current.set(key, checking);
      publish();
      try {
        const snapshots = await read(target.spaceId);
        if (owner.current !== session || operations.current.get(key) !== checking) return;
        // The strict list read rejects wrong-scope rows; no list is no proof of absence.
        if (!snapshots) return;
        const snapshot = snapshots.find((item) => item.id === target.id);
        const reflected = reflects(operation, snapshots);
        // A list can show current state, but never substitute for the original receipt.
        if (reflected || operation.status === "unknown") {
          operations.current.delete(key);
          publish();
          if (operation.status === "unknown") {
            const current = reflected
              ? snapshot
                ? "当前快照已标为长期保留"
                : "当前列表已没有这份快照"
              : "当前列表仍显示原状态，之前的操作结果未确认。如需重试，请重新发起操作。";
            toast(current);
          }
        }
      } catch {
        // Keep the pending operation available for an explicit read-only retry.
      } finally {
        // Another accepted list can settle this check and allow a new
        // operation on the same snapshot before the old read returns.
        if (owner.current === session && operations.current.get(key) === checking) {
          operations.current.set(key, operation);
          publish();
        }
      }
    },
    [publish, read, toast],
  );

  const run = useCallback(
    async (target: Target, action: Action) => {
      const session = owner.current;
      const key = keyOf(target);
      if (!session || operations.current.has(key)) return false;
      const operation: Pending = { ...target, action, status: "writing" };
      operations.current.set(key, operation);
      publish();
      try {
        await (action === "keep" ? keepSnapshot(target) : deleteSnapshot(target.id));
      } catch (error) {
        if (owner.current !== session) return false;
        if (error instanceof APIError && (error.status === 401 || error.status === 403)) {
          operations.current.delete(key);
          publish();
          toast(messageOf(error), "error");
          return false;
        }
        operations.current.set(key, { ...operation, status: "unknown", reason: statedReason(error) });
        publish();
        return true;
      }
      if (owner.current !== session) return false;
      operations.current.set(key, { ...operation, status: "confirmed" });
      publish();
      toast(action === "keep" ? "已保留这份快照，它不会再被定时清理" : `已删除快照“${target.name}”`);
      void verify(target);
      return true;
    },
    [publish, toast, verify],
  );

  // Any later list that shows a confirmed operation settles it.
  const settle = useCallback(
    (spaceId: string, snapshots: Snapshot[]) => {
      let settled = false;
      for (const [key, operation] of operations.current) {
        if (operation.spaceId !== spaceId || operation.status !== "confirmed" || !reflects(operation, snapshots))
          continue;
        operations.current.delete(key);
        settled = true;
      }
      if (settled) publish();
    },
    [publish],
  );

  const pending = visible?.userId === userId ? visible.pending : none;
  return useMemo(() => ({ pending, run, settle, verify }), [pending, run, settle, verify]);
}
