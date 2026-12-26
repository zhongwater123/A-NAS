import { APIError } from "../api/client";

export function isFailedTodoRead(error: unknown): boolean {
  return error instanceof APIError && error.status >= 500;
}
