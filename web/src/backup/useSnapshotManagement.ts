import { useCallback, useLayoutEffect, useRef, useState } from "react";

import { APIError } from "../api/client";
import type { Toast } from "../ui/workspace";
import { deleteSnapshot, keepSnapshot, messageOf, type Snapshot } from "./api";

type Action = "keep" | "delete";
type Target = Pick<Snapshot, "spaceId" | "id" | "name">;
type Pending = Target & {
  action: Action;
  status: "writing" | "confirmed" | "unknown";
  checking?: boolean;
};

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
      operations.current.set(key, { ...operation, checking: true });
      publish();
      try {
        const snapshots = await read(target.spaceId);
        if (owner.current !== session) return;
        // Do not interpret wrong-scope rows as proof of absence.
        if (!snapshots || snapshots.some((item) => item.spaceId !== target.spaceId)) return;
        const snapshot = snapshots.find((item) => item.id === target.id);
        const reflected = operation.action === "delete" ? !snapshot : !snapshot || snapshot.origin === "manual";
        // A list can show current state, but never substitute for the original receipt.
        if (reflected || operation.status === "unknown") {
          operations.current.delete(key);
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
        if (owner.current === session) {
          if (operations.current.has(key)) operations.current.set(key, operation);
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
        if (action === "keep") {
          const receipt = await keepSnapshot(target.id);
          if (receipt?.id !== target.id || receipt.spaceId !== target.spaceId || receipt.origin !== "manual")
            throw new Error("snapshot keep receipt does not match");
        } else {
          await deleteSnapshot(target.id);
        }
      } catch (error) {
        if (owner.current !== session) return false;
        if (error instanceof APIError && (error.status === 401 || error.status === 403)) {
          operations.current.delete(key);
          publish();
          toast(messageOf(error), "error");
          return false;
        }
        operations.current.set(key, { ...operation, status: "unknown" });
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

  return {
    pending: visible?.userId === userId ? visible.pending : [],
    run,
    verify,
  };
}
