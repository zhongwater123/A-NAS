// 待办's calls to /api/v1/todos. Every account reads and edits the shared
// to-dos; the server keeps each account's private ones, when there are any,
// to that account. Errors are worded by api/errorMessages.ts, domain "todos".
import { APIError, call, client } from "../api/client";
import type {
  Todo,
  TodoCategory,
  TodoEdit,
  TodoFields,
  TodoOwner,
  TodoReminder,
  TodoScope,
  TodoStage,
  TodoStatus,
} from "../api.generated";

export type { Todo, TodoCategory, TodoEdit, TodoFields, TodoOwner, TodoReminder, TodoScope, TodoStage, TodoStatus };

const todo = (todoId: string) => ({ params: { path: { todoId } } });

const requestTodos = (signal?: AbortSignal) => client.GET("/api/v1/todos", { signal });
export const listTodos = async (signal?: AbortSignal) => (await call(requestTodos(signal))).items;

function isTodoDate(value: string) {
  const at = Date.parse(value);
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(at) && new Date(at).toISOString().startsWith(value);
}

// The edit replaces every field, so recovery needs a recognizable list and
// complete editable values, not a nominal success with missing content.
export async function listTodosForEdit(signal: AbortSignal) {
  const body = await call(
    requestTodos(signal).then((result) => {
      if (result.response.ok && result.response.status !== 200) throw new APIError(0, "malformed_response");
      return result;
    }),
  );
  if (
    !Array.isArray(body?.items) ||
    body.items.some(
      (todo) =>
        typeof todo?.id !== "string" ||
        !todo.id ||
        typeof todo.title !== "string" ||
        [...todo.title.trim()].length < 1 ||
        [...todo.title.trim()].length > TITLE_MAX ||
        !CATEGORIES.includes(todo.category) ||
        (todo.due !== undefined && (typeof todo.due !== "string" || !isTodoDate(todo.due))) ||
        (todo.ownerId !== undefined && (typeof todo.ownerId !== "string" || !todo.ownerId)) ||
        (todo.ownerName !== undefined && typeof todo.ownerName !== "string") ||
        (todo.amountCents !== undefined && (!Number.isSafeInteger(todo.amountCents) || todo.amountCents < 0)) ||
        (todo.scope !== "shared" && todo.scope !== "private") ||
        (todo.status !== "open" && todo.status !== "done" && todo.status !== "ignored") ||
        !Number.isSafeInteger(todo.version) ||
        todo.version < 1,
    ) ||
    new Set(body.items.map((todo) => todo.id)).size !== body.items.length
  ) {
    throw new APIError(0, "malformed_response");
  }
  return body.items;
}
export const addTodo = (fields: TodoFields) => call(client.POST("/api/v1/todos", { body: fields }));
export const updateTodo = (todoId: string, edit: TodoEdit, signal?: AbortSignal) =>
  call(client.PATCH("/api/v1/todos/{todoId}", { ...todo(todoId), body: edit, signal }));
export const setTodoStatus = (todoId: string, status: TodoStatus) =>
  call(client.PUT("/api/v1/todos/{todoId}/status", { ...todo(todoId), body: { status } }));
export const snoozeTodo = (todoId: string, days: number) =>
  call(client.PUT("/api/v1/todos/{todoId}/snooze", { ...todo(todoId), body: { days } }));
export const listTodoOwners = async (signal?: AbortSignal) =>
  (await call(client.GET("/api/v1/todos/owners", { signal }))).items;
export const listTodoReminders = async (signal?: AbortSignal) =>
  (await call(client.GET("/api/v1/todos/reminders", { signal }))).items;
export const acknowledgeTodoReminders = (keys: string[]) =>
  call(client.POST("/api/v1/todos/reminders/seen", { body: { keys } }));

export { requestKey } from "../api/requestKey";

// The longest title, which a shared screen can show whole.
export const TITLE_MAX = 10;

export const CATEGORIES: TodoCategory[] = ["bill", "medical", "insurance", "id_document", "contract", "other"];

export const CATEGORY_LABEL: Record<TodoCategory, string> = {
  bill: "账单",
  medical: "医疗",
  insurance: "保险",
  id_document: "证件",
  contract: "合同",
  other: "其他",
};

// What a to-do of each kind asks someone to do.
export const CATEGORY_ACTION: Record<TodoCategory, string> = {
  bill: "缴费",
  medical: "复查",
  insurance: "续保",
  id_document: "换证",
  contract: "续约",
  other: "办理",
};
