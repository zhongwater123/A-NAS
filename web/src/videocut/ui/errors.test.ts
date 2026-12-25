import { describe, expect, it } from "vitest";

import { uploadFailureText } from "./errors";
import { messages } from "./messages";

describe("uploadFailureText", () => {
  it("says what failed as it said it, and that the upload failed when it said nothing (#1273 review)", () => {
    expect(uploadFailureText({ message: "busy" })).toBe("busy");
    expect(uploadFailureText({ message: "" })).toBe(messages.uploadFailed);
    expect(uploadFailureText({ reason: "failed", message: "" })).toBe(messages.uploadFailed);
    expect(uploadFailureText({ reason: "noLibrary", message: "x" })).toBe(messages.noLibrary);
  });
});
