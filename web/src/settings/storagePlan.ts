import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { APIError } from "../api/client";
import { errorText } from "../api/errorMessages";
import type { StoragePlan, VolumeLayout } from "../api.generated";
import { cancelStoragePlan, confirmStoragePlan, createStoragePlan, executeStoragePlan, getStoragePlan } from "./api";

export type PlanStep = "plan" | "confirm" | "execute" | "cancel";

type AdminScope = { userID: string };

export interface StoragePlanFlow {
  plan?: StoragePlan;
  phrase: string;
  busy?: PlanStep;
  error: string;
  awaitingReceipt: boolean;
  checkingReceipt: boolean;
  checkReceipt: () => Promise<void>;
  setPhrase: (value: string) => void;
  generate: (diskIDs: string[], layout?: VolumeLayout) => Promise<void>;
  confirm: () => Promise<void>;
  // execute starts a confirmed plan, or retries one that needs attention.
  execute: () => Promise<void>;
  // cancel gives up a plan that has not run and forgets it; it reports
  // whether the plan is gone, so the wizard can close.
  cancel: () => Promise<boolean>;
  dismiss: () => void;
  // resume shows a plan that ran on the device while this page was away.
  resume: (plan: StoragePlan) => void;
}

// useStoragePlan belongs to the desktop rather than the storage section: the
// unfinished-plan list cannot discover a plan that has not run, so closing
// settings must not lose the known plan id. A running plan is followed until
// the device finishes it.
export function useStoragePlan(adminID?: string): StoragePlanFlow {
  const [plan, setPlan] = useState<StoragePlan>();
  const [phrase, setPhrase] = useState("");
  const [busy, setBusy] = useState<PlanStep>();
  const [error, setError] = useState("");
  const [unconfirmed, setUnconfirmed] = useState<StoragePlan>();
  const [checkingReceipt, setCheckingReceipt] = useState(false);
  const [owner, setOwner] = useState(adminID);
  // Settings can close without losing the receipt; changing admins cannot.
  if (owner !== adminID) {
    setOwner(adminID);
    setPlan(undefined);
    setPhrase("");
    setBusy(undefined);
    setError("");
    setUnconfirmed(undefined);
    setCheckingReceipt(false);
  }
  const receiptRead = useRef<AbortController | undefined>(undefined);
  const access = useRef<AdminScope | undefined>(undefined);
  useLayoutEffect(() => {
    access.current = adminID ? { userID: adminID } : undefined;
    return () => {
      access.current = undefined;
      receiptRead.current?.abort();
      receiptRead.current = undefined;
    };
  }, [adminID]);
  const planID = plan?.id;
  const running = plan?.state === "running";
  useEffect(() => {
    const scope = access.current;
    if (!scope || scope.userID !== adminID || !planID || !running) return;
    let current = true;
    const timer = window.setInterval(() => {
      getStoragePlan(planID)
        .then((next) => {
          if (current && access.current === scope && next?.id === planID && observedState(next)) {
            setPlan((shown) => (shown?.id === planID && shown.state === "running" ? next : shown));
          }
        })
        // The device runs the plan regardless; the next check may reach it.
        .catch(() => undefined);
    }, 1500);
    return () => {
      current = false;
      window.clearInterval(timer);
    };
  }, [adminID, planID, running]);
  const resume = useCallback(
    (found: StoragePlan) => {
      if (!adminID || access.current?.userID !== adminID) return;
      setPlan((shown) => shown ?? found);
      setPhrase("");
      setError("");
    },
    [adminID],
  );
  // Settings re-renders with a new flow only when the plan, the phrase or the
  // progress changed, not whenever the desktop does.
  return useMemo(() => {
    const awaitingReceipt = plan !== undefined && plan === unconfirmed;
    const currentAccess = () => (access.current?.userID === adminID ? access.current : undefined);
    const readReceipt = async (original: StoragePlan, scope: AdminScope) => {
      if (access.current !== scope) return;
      receiptRead.current?.abort();
      const controller = new AbortController();
      receiptRead.current = controller;
      setCheckingReceipt(true);
      try {
        const next = await getStoragePlan(original.id, controller.signal);
        if (
          access.current !== scope ||
          receiptRead.current !== controller ||
          next?.id !== original.id ||
          next.kind !== original.kind ||
          !observedState(next)
        ) {
          return;
        }
        setPlan((shown) => (shown === original ? next : shown));
        setUnconfirmed((shown) => (shown === original ? undefined : shown));
      } catch {
        // An unavailable read cannot tell whether the device took the request.
      } finally {
        if (access.current === scope && receiptRead.current === controller) {
          receiptRead.current = undefined;
          setCheckingReceipt(false);
        }
      }
    };
    const run = async (step: PlanStep, action: () => Promise<StoragePlan>, executing?: StoragePlan) => {
      const scope = currentAccess();
      if (!scope) return;
      setBusy(step);
      setError("");
      try {
        const next = await action();
        if (access.current !== scope) return;
        if (
          executing?.state === "confirmed" &&
          (next?.id !== executing.id || next.kind !== executing.kind || !observedState(next))
        ) {
          setUnconfirmed(executing);
          void readReceipt(executing, scope);
          return;
        }
        setPlan(next);
      } catch (caught) {
        if (access.current !== scope) return;
        if (executing?.state === "confirmed" && uncertainExecutionReceipt(caught)) {
          setUnconfirmed(executing);
          void readReceipt(executing, scope);
          return;
        }
        // An explicit stop still rereads its own recorded reason.
        const stopped = executing && (caught as { code?: string } | undefined)?.code === "operation_needs_attention";
        try {
          if (stopped) {
            const next = await getStoragePlan(executing.id);
            if (access.current !== scope) return;
            if (next?.id === executing.id) setPlan((shown) => (shown === executing ? next : shown));
            else setError(storageErrorText(caught));
          } else setError(storageErrorText(caught));
        } catch {
          if (access.current === scope) setError(storageErrorText(caught));
        }
      } finally {
        if (access.current === scope) setBusy(undefined);
      }
    };
    return {
      plan,
      phrase,
      busy,
      error,
      awaitingReceipt,
      checkingReceipt,
      checkReceipt: async () => {
        const scope = currentAccess();
        if (!scope || !awaitingReceipt || !plan) return;
        await readReceipt(plan, scope);
      },
      setPhrase,
      resume,
      generate: async (diskIDs, layout) => {
        if (awaitingReceipt) return;
        setPhrase("");
        await run("plan", () => createStoragePlan(diskIDs, layout));
      },
      confirm: async () => {
        if (plan && !awaitingReceipt) await run("confirm", () => confirmStoragePlan(plan.id, phrase));
      },
      execute: async () => {
        if (plan && !awaitingReceipt) await run("execute", () => executeStoragePlan(plan.id), plan);
      },
      cancel: async () => {
        const scope = currentAccess();
        if (!scope || awaitingReceipt) return false;
        if (plan?.state !== "planned" && plan?.state !== "confirmed") {
          setPlan(undefined);
          setPhrase("");
          setError("");
          return true;
        }
        setBusy("cancel");
        setError("");
        try {
          await cancelStoragePlan(plan.id);
          if (access.current !== scope) return false;
          setPlan(undefined);
          setPhrase("");
          return true;
        } catch (caught) {
          if (access.current === scope) setError(storageErrorText(caught));
          return false;
        } finally {
          if (access.current === scope) setBusy(undefined);
        }
      },
      dismiss: () => {
        if (awaitingReceipt) return;
        setPlan(undefined);
        setPhrase("");
        setError("");
      },
    };
  }, [adminID, plan, phrase, busy, error, resume, unconfirmed, checkingReceipt]);
}

function uncertainExecutionReceipt(error: unknown): boolean {
  return (
    error instanceof APIError &&
    ((error.code === "network_error" && error.status === 0) ||
      (error.code === "malformed_response" && [0, 200, 202].includes(error.status)))
  );
}

// A still-confirmed plan cannot establish whether this request was accepted.
function observedState(plan: StoragePlan): boolean {
  return (
    plan.state === "running" ||
    plan.state === "succeeded" ||
    plan.state === "needs_attention" ||
    plan.state === "failed" ||
    plan.state === "expired" ||
    plan.state === "cancelled"
  );
}

// storageErrorText turns the storage API's error codes into what to do.
export function storageErrorText(error: unknown): string {
  return errorText(error, "storage");
}
