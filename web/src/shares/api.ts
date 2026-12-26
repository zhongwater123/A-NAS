import { APIError, apiFetch, call, client, failure } from "../api/client";
import { expectedStatus } from "../api/expectedStatus";
import type { CreateMemberShare, MemberShareEntry, operations, SaveMemberShare } from "../api.generated";
import { validateMemberShareJob, validateMemberShareMessage } from "../shares.validators.generated";

export type ShareEntry = MemberShareEntry;
export type {
  MemberShare as Share,
  MemberShareJob as Job,
  MemberShareMessage as Message,
  MemberShareNotification as ShareNotification,
  MemberShareRecipient as Recipient,
  MemberShareUnread as Unread,
} from "../api.generated";

type Direction = NonNullable<NonNullable<operations["listMemberShares"]["parameters"]["query"]>["direction"]>;

const share = (shareId: string) => ({ params: { path: { shareId } } });

export const listMembers = async () => (await call(client.GET("/api/v1/shares/members"))).items;
export const listShares = (direction: Direction, offset = 0, signal?: AbortSignal) =>
  call(client.GET("/api/v1/shares", { params: { query: { direction, offset, limit: 100 } }, signal }));
export const countUnread = (signal?: AbortSignal) => call(client.GET("/api/v1/shares/unread", { signal }));
export const getShare = (shareId: string, signal?: AbortSignal) =>
  call(client.GET("/api/v1/shares/{shareId}", { ...share(shareId), signal }));
export const viewShare = (shareId: string) => call(client.POST("/api/v1/shares/{shareId}/view", share(shareId)));
export const createShare = (body: CreateMemberShare) => call(client.POST("/api/v1/shares", { body }));
export const revokeShare = (shareId: string) => call(client.POST("/api/v1/shares/{shareId}/revoke", share(shareId)));
export const messagePageSize = 100;
const messagesRequest = (shareId: string, recipientId: string, after: number, signal?: AbortSignal) =>
  client.GET("/api/v1/shares/{shareId}/messages", {
    params: { path: { shareId }, query: { recipientId, after, limit: messagePageSize } },
    signal,
  });
export const listMessages = (shareId: string, recipientId: string, after = 0, signal?: AbortSignal) =>
  call(messagesRequest(shareId, recipientId, after, signal));
export async function readConversationPage(shareId: string, recipientId: string, after: number, signal: AbortSignal) {
  const page = await call(
    messagesRequest(shareId, recipientId, after, signal).then((result) => {
      const { data, response } = result;
      if (
        response.ok &&
        (response.status !== 200 ||
          !Array.isArray(data?.items) ||
          data.items.length > messagePageSize ||
          !data.items.every((item) => validateMemberShareMessage(item) && Number.isSafeInteger(item.id) && item.id > 0))
      ) {
        throw new APIError(response.status, "malformed_response");
      }
      return result;
    }),
  );
  return page.items;
}
type Reply = operations["sendShareMessage"]["requestBody"]["content"]["application/json"];
export const sendMessage = (shareId: string, body: Reply, userId: string) =>
  call(
    client.POST("/api/v1/shares/{shareId}/messages", { ...share(shareId), body }).then((result) => {
      const { data, response } = result;
      if (
        response.ok &&
        (response.status !== 201 ||
          !data ||
          !validateMemberShareMessage(data) ||
          data.sender.id !== userId ||
          data.text !== body.text ||
          !Number.isSafeInteger(data.id) ||
          data.id < 1)
      ) {
        throw new APIError(response.status, "malformed_response");
      }
      return result;
    }),
  );
export const markRead = (shareId: string, recipientId: string, through: number) =>
  call(client.POST("/api/v1/shares/{shareId}/read", { ...share(shareId), body: { recipientId, through } }));
export const saveShare = (shareId: string, body: SaveMemberShare) =>
  call(
    client
      .POST("/api/v1/shares/{shareId}/save", {
        ...share(shareId),
        body,
        middleware: [expectedStatus(202)],
      })
      .then((result) => {
        const { data, response } = result;
        // Only a job receipt for this share can settle the submitted save attempt.
        if (response.ok && (!validateMemberShareJob(data) || !data?.id.trim() || data.shareId !== shareId)) {
          throw new APIError(response.status, "malformed_response");
        }
        return result;
      }),
  );
export const listJobs = async (shareId: string, signal?: AbortSignal) =>
  (await call(client.GET("/api/v1/shares/{shareId}/jobs", { ...share(shareId), signal }))).items;
export const listShareNotifications = async (after: number, signal?: AbortSignal) =>
  (await call(client.GET("/api/v1/shares/notifications", { params: { query: { after, limit: 100 } }, signal }))).items;
export const contentURL = (shareId: string, entry: ShareEntry, preview = false) =>
  `/api/v1/shares/${encodeURIComponent(shareId)}/entries/${encodeURIComponent(entry.id)}/${preview ? "preview" : "content"}`;
export async function readText(id: string, entry: ShareEntry, signal: AbortSignal) {
  // A bounded request avoids loading an arbitrary large text file into the UI.
  const response = await apiFetch(contentURL(id, entry), {
    signal,
    credentials: "same-origin",
    headers: { Range: "bytes=0-262143" },
  });
  if (!response.ok) throw failure(response.status, await response.json().catch(() => undefined));
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let result = "",
    size = 0;
  try {
    while (size < 262144) {
      const { done, value } = await reader.read();
      if (done) break;
      const part = value.subarray(0, 262144 - size);
      result += decoder.decode(part, { stream: true });
      size += part.length;
    }
    return result + decoder.decode();
  } finally {
    await reader.cancel();
  }
}
export { requestKey } from "../api/requestKey";
