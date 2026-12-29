import { useMutation, useMutationState } from "@tanstack/react-query";
import { useEffect, useRef } from "react";

import { APIError, watchSession } from "../api/client";
import { setTodoStatus, snoozeTodo, type Todo, type TodoStatus } from "./api";
import { checkTodoAction, readListAgain, settleTodoAction, todoClient } from "./queries";

type Change = { kind: "status"; status: TodoStatus } | { kind: "snooze"; days: number };
type Action = Change | { kind: "check" };
type Request = { item: Todo; action: Action; current: () => boolean };
type Outcome =
  | { kind: "confirmed"; item: Todo; action: Change }
  | { kind: "rejected"; error: unknown }
  | { kind: "unknown"; checked: boolean };
type RowState = "pending" | "unknown";

class UncheckedTodoAction extends Error {}

const actionKey = (account: string) => ["todos", account, "row-action"] as const;
const cache = todoClient.getMutationCache();
const records = (account: string) => cache.findAll({ mutationKey: actionKey(account), exact: true });

function rowState(state: { variables?: unknown; status: string; error: unknown }) {
  const request = state.variables as Request | undefined;
  if (!request?.current()) return undefined;
  const kind: RowState | undefined =
    state.status === "pending" ? "pending" : state.error instanceof UncheckedTodoAction ? "unknown" : undefined;
  return kind && { id: request.item.id, kind };
}

// Only unchecked outcomes need to stay after settlement. This listener
// also releases successful or refused actions after their window closed.
cache.subscribe((event) => {
  if (event.type !== "updated") return;
  const { mutation } = event;
  const key = mutation.options.mutationKey;
  if (
    key?.[0] === "todos" &&
    key[2] === "row-action" &&
    mutation.state.status !== "pending" &&
    !rowState(mutation.state)
  )
    cache.remove(mutation);
});

export function todoActionBlocked(account: string, id: string) {
  return records(account).some(({ state }) => rowState(state)?.id === id);
}

export function useTodoActionStates(account: string) {
  const states = useMutationState(
    { filters: { mutationKey: actionKey(account), exact: true }, select: ({ state }) => rowState(state) },
    todoClient,
  );
  const byId = new Map<string, RowState>();
  for (const state of states) {
    if (state && byId.get(state.id) !== "pending") byId.set(state.id, state.kind);
  }
  return byId;
}

function refused(error: unknown) {
  return (
    error instanceof APIError &&
    ((error.status === 409 && error.code === "conflict") ||
      (error.status === 422 && error.code === "validation_failed") ||
      (error.status === 404 && error.code === "not_found"))
  );
}

// The mutation cache owns submitted actions even when the window is closed.
// A row can have one pending action or an unverified outcome, never a queue.
export function useTodoActions(account: string, notify: (outcome: Outcome) => void) {
  const states = useTodoActionStates(account);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const mutation = useMutation(
    {
      mutationKey: actionKey(account),
      // Pending and unchecked rows survive close/reopen. Settled, checked
      // records are removed on settlement rather than retaining an action history.
      gcTime: Infinity,
      retry: false,
      networkMode: "always",
      mutationFn: async ({ item, action, current }: Request) => {
        if (!current()) return;
        const say = (outcome: Outcome) => {
          if (mounted.current && current()) notify(outcome);
        };
        if (action.kind !== "check") {
          try {
            const next =
              action.kind === "status" ? await setTodoStatus(item, action.status) : await snoozeTodo(item, action.days);
            if (!current()) return;
            await settleTodoAction(account, next, current);
            say({ kind: "confirmed", item: next, action });
            return;
          } catch (error) {
            if (!current()) return;
            if (refused(error)) {
              say({ kind: "rejected", error });
              if (error instanceof APIError && error.status !== 422) void readListAgain(account);
              return;
            }
          }
        }
        let checked = false;
        try {
          checked = await checkTodoAction(account, current);
        } catch {
          // A failed GET is not confirmation of the older write.
        }
        if (!current()) return;
        say({ kind: "unknown", checked });
        if (!checked) throw new UncheckedTodoAction();
      },
    },
    todoClient,
  );
  const run = (item: Todo, action: Change) => {
    if (todoActionBlocked(account, item.id)) return;
    mutation.mutate({ item, action, current: watchSession() });
  };
  const check = (item: Todo) => {
    const blocked = records(account).filter(({ state }) => rowState(state)?.id === item.id);
    if (!blocked.length || blocked.some(({ state }) => rowState(state)?.kind === "pending")) return;
    mutation.mutate({ item, action: { kind: "check" }, current: watchSession() });
    for (const record of blocked) cache.remove(record);
  };
  return { state: (id: string) => states.get(id), blocked: (id: string) => todoActionBlocked(account, id), run, check };
}
