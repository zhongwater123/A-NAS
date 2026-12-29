// 待办's data through TanStack Query (#271). The 待办 window and the desktop's
// notice share this one cache, so 知道了 in one takes the reminder away in
// both. Every key carries the account: a page signed in as someone else
// never shows what the last account read, and what another account read is
// dropped as soon as this one reads.
import { QueryClient, useMutation, useMutationState, useQuery } from "@tanstack/react-query";
import { useEffect } from "react";

import { APIError } from "../api/client";
import { untilNextDay } from "../lib/time";
import {
  acknowledgeTodoReminders,
  listTodoOwners,
  listTodoReminders,
  listTodos,
  listTodosForEdit,
  type Todo,
  type TodoOwner,
  type TodoReminder,
} from "./api";

// A request the server refused (4xx) is not tried again; one it could not
// answer is, once.
const retry = (failures: number, error: unknown) => failures < 1 && !(error instanceof APIError && error.status < 500);

// Reads happen when a window opens, when the page comes back into view
// (refetchOnWindowFocus), just after local midnight, when what is due moves a
// day closer (dueRefetch), and after a change (changedTodo); nothing polls.
export const todoClient = new QueryClient({
  defaultOptions: { queries: { retry, refetchOnReconnect: false } },
});
// Without a QueryClientProvider nothing mounts the client, and an unmounted
// client does not hear the page come back into view. It lives as long as
// the page.
todoClient.mount();

// What is due changes at local midnight: a page that stays open, such as the
// local console, reads again just after it. A hidden page waits until it is
// seen again, which reads anyway.
const dueRefetch = { refetchInterval: () => untilNextDay(), refetchIntervalInBackground: false } as const;

const keys = {
  account: (account: string) => ["todos", account] as const,
  list: (account: string) => ["todos", account, "list"] as const,
  owners: (account: string) => ["todos", account, "owners"] as const,
  reminders: (account: string) => ["todos", account, "reminders"] as const,
  acknowledge: (account: string) => ["todos", account, "acknowledge"] as const,
};

const noReminders: TodoReminder[] = [];
const noOwners: TodoOwner[] = [];

// useOnlyAccount drops what another account read, such as the one signed in
// before on the same page.
function useOnlyAccount(account: string) {
  useEffect(() => {
    todoClient.removeQueries({ predicate: (query) => query.queryKey[0] === "todos" && query.queryKey[1] !== account });
    const mutations = todoClient.getMutationCache();
    for (const record of mutations.findAll({
      predicate: ({ options }) =>
        options.mutationKey?.[0] === "todos" &&
        options.mutationKey[2] === "row-action" &&
        options.mutationKey[1] !== account,
    }))
      mutations.remove(record);
  }, [account]);
}

/** The to-dos the account sees, in the server's order: the most urgent first. */
export function useTodos(account: string) {
  useOnlyAccount(account);
  return useQuery(
    { queryKey: keys.list(account), queryFn: ({ signal }) => listTodos(signal), ...dueRefetch },
    todoClient,
  );
}

/** Reads the to-dos now, as when another window asks for one that may be new. */
export function readTodos(account: string): Promise<Todo[]> {
  return todoClient.fetchQuery({ queryKey: keys.list(account), queryFn: ({ signal }) => listTodos(signal) });
}

/** The accounts a to-do can be given to; none while they are read or when they cannot be. */
export function useTodoOwners(account: string): TodoOwner[] {
  const query = useQuery(
    { queryKey: keys.owners(account), queryFn: ({ signal }) => listTodoOwners(signal), staleTime: 60_000 },
    todoClient,
  );
  return query.data ?? noOwners;
}

/** What to remind the account of now. Once the session is gone (401), nothing: not what was read before. */
export function useTodoReminders(account: string): TodoReminder[] {
  useOnlyAccount(account);
  const query = useQuery(
    { queryKey: keys.reminders(account), queryFn: ({ signal }) => listTodoReminders(signal), ...dueRefetch },
    todoClient,
  );
  const pending = useMutationState(
    {
      filters: { mutationKey: keys.acknowledge(account), exact: true, status: "pending" },
      // Only useAcknowledgeReminders writes mutations under this key.
      select: (mutation) => mutation.state.variables as string[],
    },
    todoClient,
  );
  if (query.error instanceof APIError && query.error.status === 401) return noReminders;
  const reminders = query.data ?? noReminders;
  if (!pending.length) return reminders;
  const hiddenKeys = new Set(pending.flat());
  return reminders.filter((reminder) => !hiddenKeys.has(reminder.key));
}

/** 知道了: hide pending keys in both views, and remove only confirmed keys from the list. */
export function useAcknowledgeReminders(account: string) {
  const key = keys.reminders(account);
  return useMutation(
    {
      mutationKey: keys.acknowledge(account),
      // The local NAS may still be reachable. Never queue this acknowledgement
      // for a later connection, when another account could be signed in.
      networkMode: "always",
      mutationFn: (acknowledged: string[]) => acknowledgeTodoReminders(acknowledged),
      onSuccess: async (_result, acknowledged) => {
        // A read already on its way may have left before the confirmation.
        await todoClient.cancelQueries({ queryKey: key });
        // A cache write would clear a 401 already reported by a newer read.
        const error = todoClient.getQueryState(key)?.error;
        if (error instanceof APIError && error.status === 401) return;
        todoClient.setQueryData<TodoReminder[]>(key, (current) =>
          current?.filter((reminder) => !acknowledged.includes(reminder.key)),
        );
      },
      onSettled: () => {
        // A failed write reveals its reminders without waiting for this read.
        void todoClient.invalidateQueries({ queryKey: key });
      },
    },
    todoClient,
  );
}

/**
 * Shows a to-do the server just returned at once, then reads the list and
 * the reminders again: the server orders the list, and a change can start
 * the reminders over or end them. A read already on its way left before the
 * change, so it is replaced.
 */
export function changedTodo(account: string, todo: Todo): void {
  todoClient.setQueryData<Todo[]>(
    keys.list(account),
    (current) =>
      current &&
      (current.some((item) => item.id === todo.id)
        ? current.map((item) => (item.id === todo.id ? todo : item))
        : [...current, todo]),
  );
  void todoClient.invalidateQueries({ queryKey: keys.list(account) });
  void todoClient.invalidateQueries({ queryKey: keys.reminders(account) });
}

/** Refresh the list and reminders after an ambiguous row action, without
 * treating the current list as a receipt for that action. */
export async function checkTodoAction(account: string, current: () => boolean) {
  const items = await readTodoEditList(account, current);
  if (!items || !current()) return false;
  void todoClient.invalidateQueries({ queryKey: keys.reminders(account), exact: true });
  return true;
}

/** A preceding list read cannot replace the acknowledged row. */
export async function settleTodoAction(account: string, item: Todo, current: () => boolean) {
  await todoClient.cancelQueries({ queryKey: keys.list(account), exact: true });
  if (!current()) return;
  // A successful status receipt can predate an edit already observed by the list.
  // The edit version orders those edits, not status changes within one version.
  const observed = todoClient.getQueryData<Todo[]>(keys.list(account))?.find((row) => row.id === item.id);
  changedTodo(account, observed && observed.version > item.version ? observed : item);
}

/** Reads the list again, as when someone else changed a to-do first. */
export function readListAgain(account: string): Promise<void> {
  return todoClient.invalidateQueries({ queryKey: keys.list(account) });
}

// Conflict recovery must not join a read that left before the rejected
// edit. Unlike the ordinary list policy, this check makes one attempt.
export async function readTodoEditList(account: string, current: () => boolean): Promise<Todo[] | undefined> {
  const queryKey = keys.list(account);
  await todoClient.cancelQueries({ queryKey, exact: true });
  if (!current()) return undefined;
  return todoClient.fetchQuery({
    queryKey,
    queryFn: ({ signal }) => listTodosForEdit(signal),
    staleTime: 0,
    retry: false,
    networkMode: "always",
  });
}

// A refused/vanished item must not return from a previous list read. Keep
// any list access error in place rather than turning it into a cached empty.
export function forgetUnreadableTodos(account: string, id?: string) {
  const queryKey = keys.list(account);
  void todoClient.cancelQueries({ queryKey, exact: true });
  const query = todoClient.getQueryCache().find<Todo[]>({ queryKey, exact: true });
  if (query?.state.data) {
    query.setState({
      data: id === undefined ? undefined : query.state.data.filter((item) => item.id !== id),
      dataUpdatedAt: id === undefined ? 0 : query.state.dataUpdatedAt,
    });
  }
}

/** Reads the account's to-dos and reminders again now, as when someone wakes the local console. */
export function readAgain(account: string): Promise<void> {
  return todoClient.invalidateQueries({ queryKey: keys.account(account) }, { cancelRefetch: false });
}

/** For tests: forget everything read. */
export function forgetTodos(): void {
  todoClient.clear();
}
