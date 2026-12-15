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
  // so nothing else is offered until a read of the same plan tells its state.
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
  private timer?: ReturnType<typeof setInterval>;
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
    clearInterval(this.timer);
  }

  private set(change: Partial<StoragePlanView>) {
    this.view = { ...this.view, ...change };
    if (this.view.plan?.state !== "running" || this.ended) {
      clearInterval(this.timer);
      this.timer = undefined;
    } else {
      this.timer ??= setInterval(() => void this.follow(), followEvery);
    }
    for (const listener of this.listeners) listener();
  }

  // follow reads a running plan until the device finishes it.
  private async follow() {
    const { plan } = this.view;
    if (!plan) return;
    // The device runs the plan regardless; the next check may reach it.
    const next = await about(plan, getStoragePlan(plan.id)).catch(() => undefined);
    const shown = this.view.plan;
    if (next && shown?.id === plan.id && shown.state === "running") this.set({ plan: next });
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
    if (!plan || awaitingReceipt) return;
    this.set({ busy: "execute", error: "" });
    try {
      this.set({ plan: await about(plan, executeStoragePlan(plan.id)), busy: undefined });
    } catch (caught) {
      if (plan.state === "confirmed" && answerLost(caught)) {
        this.set({ awaitingReceipt: true, busy: undefined });
        await this.checkReceipt();
        return;
      }
      // A plan that stopped on the device says where and why.
      const stopped =
        (caught as { code?: string }).code === "operation_needs_attention"
          ? await about(plan, getStoragePlan(plan.id)).catch(() => undefined)
          : undefined;
      this.set({ ...(stopped ? { plan: stopped } : { error: storageErrorText(caught) }), busy: undefined });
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
    // A read that fails cannot tell whether the device took the request.
    const next = await about(plan, getStoragePlan(plan.id, check.signal)).catch(() => undefined);
    if (this.check !== check) return;
    // Nor can a plan that is still confirmed.
    if (!next || next.state === "confirmed") this.set({ checkingReceipt: false });
    else this.set({ plan: next, awaitingReceipt: false, checkingReceipt: false });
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
  return error instanceof APIError && (error.code === "network_error" || error.code === "malformed_response");
}

// storageErrorText turns the storage API's error codes into what to do.
export function storageErrorText(error: unknown): string {
  return errorText(error, "storage");
}
