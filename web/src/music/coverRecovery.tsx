import { onlineManager } from "@tanstack/react-query";
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";

import { watchSession } from "../api/client";

const recoveryLimit = 12;
const CoverRecovery = createContext<
  | {
      observe: (element: HTMLElement) => (() => void) | undefined;
      opportunity: (element: Element) => { id: number; allowed: boolean } | undefined;
    }
  | undefined
>(undefined);

function applyVisibility(visible: Set<Element>, changes: IntersectionObserverEntry[]) {
  for (const change of changes) {
    if (change.isIntersecting && change.intersectionRatio > 0 && change.target.isConnected) visible.add(change.target);
    else visible.delete(change.target);
  }
}

export function CoverRecoveryProvider({ shown, children }: { shown: boolean; children: ReactNode }) {
  const [sessionActive] = useState(watchSession);
  const [batch, setBatch] = useState<{ id: number; tracker: IntersectionObserver; targets: readonly Element[] }>();
  const batchId = useRef(0);
  const visible = useRef(new Set<Element>());
  const observer = useRef<IntersectionObserver>(null);
  const observe = useCallback((element: HTMLElement) => {
    const tracker = observer.current;
    if (!tracker) return;
    tracker.observe(element);
    return () => {
      tracker.unobserve(element);
      visible.current.delete(element);
    };
  }, []);

  useEffect(() => {
    if (typeof IntersectionObserver === "undefined") return;
    // This is actual DOM visibility, not a registry of current catalog covers.
    const visibleFailures = visible.current;
    const tracker = new IntersectionObserver((changes) => {
      if (observer.current === tracker) applyVisibility(visibleFailures, changes);
    });
    observer.current = tracker;
    return () => {
      observer.current = null;
      tracker.disconnect();
      visibleFailures.clear();
    };
  }, []);

  useEffect(() => {
    let wasOnline = onlineManager.isOnline();
    return onlineManager.subscribe((online) => {
      const recovered = !wasOnline && online;
      wasOnline = online;
      if (!recovered || !shown || !sessionActive()) return;
      const tracker = observer.current;
      if (!tracker) return;
      applyVisibility(visible.current, tracker.takeRecords());
      const targets: Element[] = [];
      for (const element of visible.current) {
        if (element.isConnected && !element.closest("[hidden]")) targets.push(element);
        if (targets.length >= recoveryLimit) break;
      }
      if (targets.length) setBatch({ id: ++batchId.current, tracker, targets });
    });
  }, [sessionActive, shown]);

  // Consumers run after React commits, which may be after a minimize,
  // sign-out or observer teardown in the same batch as the online edge.
  const opportunity = useCallback(
    (element: Element) => {
      if (!batch?.targets.includes(element)) return;
      return {
        id: batch.id,
        allowed:
          batch.tracker === observer.current &&
          shown &&
          sessionActive() &&
          element.isConnected &&
          !element.closest("[hidden]") &&
          visible.current.has(element),
      };
    },
    [batch, sessionActive, shown],
  );
  const value = useMemo(() => ({ observe, opportunity }), [observe, opportunity]);
  return <CoverRecovery.Provider value={value}>{children}</CoverRecovery.Provider>;
}

export function useFailedCoverRecovery(retry: () => void) {
  const root = useRef<HTMLSpanElement>(null);
  const recovery = useContext(CoverRecovery);
  const observe = recovery?.observe;
  useEffect(() => {
    if (root.current) return observe?.(root.current);
  }, [observe]);
  const opportunity = recovery?.opportunity;
  const consumed = useRef(0);
  useEffect(() => {
    if (!root.current) return;
    const attempt = opportunity?.(root.current);
    if (!attempt || consumed.current === attempt.id) return;
    consumed.current = attempt.id;
    if (attempt.allowed) retry();
  }, [opportunity, retry]);
  return root;
}
