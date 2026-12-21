import { APIError, call, client } from "../api/client";
import type { Transfer, TransferLocation } from "../api.generated";

export type { Transfer, TransferFailure, TransferLocation } from "../api.generated";
export type TransferDirection = Transfer["direction"];
export type TransferState = Transfer["state"];
export type TransferFolder = TransferLocation["folders"][number];

const transfer = (transferId: string) => ({ params: { path: { transferId } } });

export const uploadEndpoint = "/api/v1/uploads";
export const uploadURL = (transferId: string) => `${uploadEndpoint}/${encodeURIComponent(transferId)}`;
export const listTransfers = async (signal?: AbortSignal) =>
  (await call(client.GET("/api/v1/transfers", { signal }))).items;
export const getTransfer = (transferId: string) =>
  call(client.GET("/api/v1/transfers/{transferId}", transfer(transferId)));
export const createDownload = (entryIds: string[]) =>
  call(
    client.POST("/api/v1/transfers/downloads", { body: { entryIds } }).then((result) => {
      const { data, response } = result;
      // Only the checked 201 ticket confirms a prepared browser download.
      if (response.ok && (response.status !== 201 || !data?.contentUrl)) {
        throw new APIError(response.status, "malformed_response");
      }
      return result;
    }),
  );
export const pauseTransfer = (transferId: string) =>
  call(client.POST("/api/v1/transfers/{transferId}/pause", transfer(transferId)));
export const cancelTransfer = (transferId: string) =>
  call(client.POST("/api/v1/transfers/{transferId}/cancel", transfer(transferId)));
export const cancelServerTransfer = async (transferId: string, signal: AbortSignal) => {
  const pending = client.POST("/api/v1/transfers/{transferId}/cancel", { ...transfer(transferId), signal });
  const result = await call(pending);
  return (await pending).response.status === 200 ? result : undefined;
};
export const checkServerTransfer = async (transferId: string, signal: AbortSignal) => {
  const pending = client.GET("/api/v1/transfers/{transferId}", { ...transfer(transferId), signal });
  const result = await call(pending);
  return (await pending).response.status === 200 ? result : undefined;
};
export const removeTransfer = (transferId: string) =>
  call(client.DELETE("/api/v1/transfers/{transferId}", transfer(transferId)));
export const clearFinishedTransfers = (signal?: AbortSignal) =>
  call(
    client.DELETE("/api/v1/transfers", { signal }).then((result) => {
      if (result.response.ok && result.response.status !== 204) {
        throw new APIError(result.response.status, "malformed_response");
      }
      return result;
    }),
  );

export const dismissTransfer = (transferId: string, signal: AbortSignal) =>
  call(
    client.DELETE("/api/v1/transfers/{transferId}", { ...transfer(transferId), signal }).then((result) => {
      if (result.response.ok && result.response.status !== 204) {
        throw new APIError(result.response.status, "malformed_response");
      }
      return result;
    }),
  );

export const readDismissedTransfer = (transferId: string, signal: AbortSignal) =>
  call(
    client.GET("/api/v1/transfers/{transferId}", { ...transfer(transferId), signal }).then((result) => {
      if (result.response.ok && (result.response.status !== 200 || result.data?.id !== transferId)) {
        throw new APIError(result.response.status, "malformed_response");
      }
      return result;
    }),
  );
