import { APIError, call, client } from "../api/client";
import { receipt } from "../api/receipt";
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
// A cancel answers how the transfer ended: it may have completed before.
export const cancelTransfer = (transferId: string, signal?: AbortSignal) =>
  receipt(
    client.POST("/api/v1/transfers/{transferId}/cancel", { ...transfer(transferId), signal }),
    200,
    (data) => data?.id === transferId && ["canceled", "completed", "failed"].includes(data.state),
  );
export const removeTransfer = (transferId: string, signal?: AbortSignal) =>
  receipt(client.DELETE("/api/v1/transfers/{transferId}", { ...transfer(transferId), signal }), 204);
