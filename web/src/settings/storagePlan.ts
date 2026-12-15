import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { useMemo, useSyncExternalStore } from "react";

import { APIError } from "../api/client";
import { errorText } from "../api/errorMessages";
import type { StoragePlan, VolumeLayout } from "../api.generated";
import { validateStoragePlan } from "../storage.validators.generated";
import { cancelStoragePlan, confirmStoragePlan, createStoragePlan, executeStoragePlan, getStoragePlan } from "./api";
import type { StoragePlanSlot } from "./storagePlanSlot";

export type PlanStep = "plan" | "confirm" | "execute" | "cancel";

interface StoragePlanView {
  plan?: StoragePlan;
  phrase: string;
  busy?: PlanStep;
  error: string;
  // awaitingReceipt: the plan was sent to run and no usable answer came back,
  // so nothing else is offered until the same plan can be read.
  awaitingReceipt: boolean;
  checkingReceipt: boolean;
}

const followEvery = 1500;

// StoragePlanStore takes the administrator's storage plan from planning to
// its end. It lives outside React, in the desktop's slot, so that the plan and
// the requests about it go on while the settings window is closed.
export class StoragePlanStore {
  private view: StoragePlanView = { phrase: "", error: "", awaitingReceipt: false, checkingReceipt: false };
  private listeners = new Set<() => void>();
  // following is the run of the plan being followed. Its reads end with it: a
  // slow one must not answer for the next run of the same plan.
  private following?: QueryObserver<StoragePlan>;
  private check?: AbortController;
  private ended = false;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = () => this.view;

  // end stops every read, as when the administrator signs out. A request that
  // changes something is left to the device; its answer starts no read.
  end() {
    this.ended = true;
    this.check?.abort();
    this.unfollow();
  }

  private unfollow() {
    this.following?.destroy();
    this.following = undefined;
  }

  private set(change: Partial<StoragePlanView>) {
    this.view = { ...this.view, ...change };
    const { plan } = this.view;
    if (plan?.state !== "running" || this.ended) this.unfollow();
    else if (!this.following) this.follow(plan);
    for (const listener of this.listeners) listener();
  }

  // Each run owns its observer. A slow read stays the only read in flight,
  // even when settings closes, and cannot answer for a later retry.
  private follow(plan: StoragePlan) {
    this.following = new QueryObserver<StoragePlan>(new QueryClient(), {
      queryKey: ["storagePlan", plan.id],
      queryFn: ({ signal }) => about(plan, getStoragePlan(plan.id, signal)),
      initialData: plan,
      refetchOnMount: false,
      refetchInterval: followEvery,
      refetchIntervalInBackground: true,
      networkMode: "always",
      gcTime: 0,
      retry: false,
    });
    this.following.subscribe(({ data, isFetching, isSuccess }) => {
      if (!isFetching && isSuccess) this.set({ plan: data });
    });
  }

  setPhrase = (phrase: string) => this.set({ phrase });

  generate = async (diskIDs: string[], layout?: VolumeLayout) => {
    if (this.view.awaitingReceipt) return;
    this.set({ phrase: "" });
    await this.run("plan", () => createStoragePlan(diskIDs, layout));
  };

  confirm = async () => {
    const { plan, phrase, awaitingReceipt } = this.view;
    if (plan && !awaitingReceipt) await this.run("confirm", () => confirmStoragePlan(plan.id, phrase));
  };

  private async run(busy: PlanStep, action: () => Promise<StoragePlan>) {
    this.set({ busy, error: "" });
    try {
      this.set({ plan: await action(), busy: undefined });
    } catch (caught) {
      this.set({ error: storageErrorText(caught), busy: undefined });
    }
  }

  // execute starts a confirmed plan, or retries one that needs attention.
  execute = async () => {
    const { plan, awaitingReceipt } = this.view;
    if (!plan || awaitingReceipt || this.view.busy || this.ended) return;
    this.set({ busy: "execute", error: "" });
    try {
      this.set({ plan: await about(plan, executeStoragePlan(plan.id)), busy: undefined });
    } catch (caught) {
      if (this.ended) return;
      if (answerLost(caught) || (caught instanceof APIError && caught.code === "operation_needs_attention")) {
        this.set({ awaitingReceipt: true, busy: undefined });
        await this.checkReceipt();
        return;
      }
      this.set({ error: storageErrorText(caught), busy: undefined });
    }
  };

  // checkReceipt reads the plan whose execution got no answer. It never sends
  // the execution again; a new check takes over from one still under way.
  checkReceipt = async () => {
    const { plan, awaitingReceipt } = this.view;
    if (!plan || !awaitingReceipt || this.ended) return;
    this.check?.abort();
    const check = new AbortController();
    this.check = check;
    this.set({ checkingReceipt: true });
    const next = await about(plan, getStoragePlan(plan.id, check.signal)).catch(() => undefined);
    if (this.check !== check) return;
    // A read that fails cannot tell whether the device took the request.
    if (!next) return this.set({ checkingReceipt: false });
    // A plan still confirmed has not started, and the device reads one whose
    // time ran out as confirmed too: waiting on would never end. The
    // administrator runs or cancels it again, which is safe if the request
    // does arrive late: the device starts a plan once and cancels none that runs.
    const error = next.state === "confirmed" ? "没有收到执行结果。刚才核对时，设备还没有开始执行这项计划。" : "";
    this.set({ plan: next, error, awaitingReceipt: false, checkingReceipt: false });
  };

  // cancel gives up a plan that has not run and forgets it; it reports
  // whether the plan is gone, so the wizard can close.
  cancel = async () => {
    const { plan, awaitingReceipt } = this.view;
    if (awaitingReceipt) return false;
    if (plan?.state === "planned" || plan?.state === "confirmed") {
      this.set({ busy: "cancel", error: "" });
      try {
        await cancelStoragePlan(plan.id);
      } catch (caught) {
        this.set({ error: storageErrorText(caught), busy: undefined });
        return false;
      }
    }
    this.dismiss();
    return true;
  };

  dismiss = () => {
    if (!this.view.awaitingReceipt) this.set({ plan: undefined, phrase: "", busy: undefined, error: "" });
  };

  // resume shows a plan that ran on the device while this page was away,
  // unless one is shown or being made here.
  resume = (found: StoragePlan) => {
    if (!this.view.plan && !this.view.busy) this.set({ plan: found, phrase: "", error: "" });
  };
}

export type StoragePlanFlow = StoragePlanView &
  Pick<
    StoragePlanStore,
    "setPhrase" | "generate" | "confirm" | "execute" | "checkReceipt" | "cancel" | "dismiss" | "resume"
  >;

const storeIn = (slot: StoragePlanSlot) => {
  slot.store ??= new StoragePlanStore();
  return slot.store;
};

export function useStoragePlan(slot: StoragePlanSlot): StoragePlanFlow {
  const store = storeIn(slot);
  const view = useSyncExternalStore(store.subscribe, store.getSnapshot);
  return useMemo(() => {
    const { setPhrase, generate, confirm, execute, checkReceipt, cancel, dismiss, resume } = store;
    return { ...view, setPhrase, generate, confirm, execute, checkReceipt, cancel, dismiss, resume };
  }, [store, view]);
}

// about waits for what the device says of the plan. The wizard offers its next
// step by it, so a body that breaks the contract or is about another plan is no answer.
async function about(plan: StoragePlan, answer: Promise<StoragePlan>): Promise<StoragePlan> {
  const next = await answer;
  if (!validateStoragePlan(next) || next.id !== plan.id) throw new APIError(0, "malformed_response");
  return next;
}

// answerLost: the request may have reached the device all the same. Every
// other failure is the device's own refusal.
function answerLost(error: unknown): boolean {
  return (
    error instanceof APIError &&
    (error.code === "network_error" ||
      error.code === "malformed_response" ||
      (error.status >= 500 && error.code === "request_failed"))
  );
}

// storageErrorText turns the storage API's error codes into what to do.
export function storageErrorText(error: unknown): string {
  return errorText(error, "storage");
}
