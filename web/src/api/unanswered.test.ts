import { afterEach, expect, it, vi } from "vitest";

import { APIError } from "./client";
import { afterFailedWrite, alreadyGone, refusalReason } from "./unanswered";

afterEach(() => vi.useRealTimers());

it("gives a reason only when the NAS turned the write down", () => {
  const reasons: [Error, string][] = [
    [new APIError(422, "validation_failed"), "填写的内容不符合要求"],
    [new APIError(507, "insufficient_storage"), "数据卷剩余空间不足"],
    [new APIError(409, "a_code_without_text"), "请求失败，请稍后重试"],
    [new APIError(0, "network_error"), ""],
    [new APIError(200, "malformed_response"), ""],
    [new APIError(502, "request_failed"), ""],
    [new APIError(500, "internal_error"), ""],
    [new APIError(503, "a_code_without_text"), ""],
    [new APIError(423, "upload_receipt_pending"), ""],
    [new TypeError("anything else"), ""],
  ];
  for (const [error, reason] of reasons) expect(refusalReason(error), String(error)).toBe(reason);
});

it("takes only the product's own answer as proof that something is gone", () => {
  expect(alreadyGone(new APIError(404, "not_found"))).toBe(true);
  expect(alreadyGone(new APIError(404, "request_failed"))).toBe(false);
});

it("reads the list again after every failure and says how that went", async () => {
  const lost = new APIError(0, "network_error");
  const refused = new APIError(422, "validation_failed");
  const read = vi.fn(async () => {});
  const fail = vi.fn(async () => Promise.reject(lost));
  expect(await afterFailedWrite(lost, read)).toEqual({ text: "没有收到 NAS 的答复，请核对列表", stale: false });
  expect(await afterFailedWrite(refused, read)).toEqual({ text: "填写的内容不符合要求", stale: false });
  expect(read).toHaveBeenCalledTimes(2);
  expect(await afterFailedWrite(lost, fail)).toEqual({ text: "没有收到 NAS 的答复，列表也没有更新", stale: true });
  expect(await afterFailedWrite(refused, fail)).toEqual({ text: "填写的内容不符合要求", stale: false });
});

it("stops waiting for a list that does not come", async () => {
  vi.useFakeTimers();
  const settled = afterFailedWrite(new APIError(0, "network_error"), () => new Promise(() => {}));
  await vi.advanceTimersByTimeAsync(15_000);
  expect((await settled).stale).toBe(true);
});
