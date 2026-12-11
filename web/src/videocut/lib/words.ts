import type { VideoCutFailure } from "../../api.generated";
import { messages } from "../ui/messages";

// failureReason is why a project failed, as its card and 生成失败 say it: the
// cause where the server gives one (#952 b), else the reason.
export const failureReason = (failure: VideoCutFailure): string =>
  failure.cause ? messages.failureCauseReason[failure.cause] : messages.failure[failure.reason];

// forMember is a failure as VideoCut wrote it for the member, or nothing for its own diagnostics.
export function forMember(error?: string): string | undefined {
  return error && /[\u4e00-\u9fff]/.test(error) ? error : undefined;
}
