import { expect, it, vi } from "vitest";

import { createImportTracking } from "./importTracking";

it("sends local readings before project creation and keeps the draft target after creation", () => {
  let now = 1_000;
  const send = vi.fn();
  const tracker = createImportTracking(send, () => now);
  tracker.begin([23, 29]);
  const draft = tracker.draftId;
  const started = send.mock.calls[0][1];
  expect(draft).toMatch(/^import:/);
  expect(started.data).toEqual({ importBatch: expect.any(String), files: 2 });
  tracker.result(23, 15.5, false);
  tracker.closeDraft();
  now = 2_100;
  tracker.result(29, 0, true);
  tracker.result(29, 0, true);
  expect(send).toHaveBeenCalledTimes(2);
  expect(send).toHaveBeenLastCalledWith(draft, {
    name: "import.done",
    at: new Date(now).toISOString(),
    data: {
      importBatch: started.data.importBatch,
      files: 2,
      durationMs: 1_100,
      footageSeconds: 15.5,
      failedFiles: 1,
      cancelledFiles: 0,
    },
  });
  tracker.begin([31]);
  expect(tracker.draftId).not.toBe(draft);
});

it("gives an existing work a separate batch when a cancelled read is retried", () => {
  const send = vi.fn();
  const tracker = createImportTracking(send, () => 1_000);
  tracker.begin([23], "work");
  tracker.discard([23]);
  tracker.begin([23], "work");
  tracker.result(23, 3, false);
  const events = send.mock.calls.map(([target, event]) => [
    target,
    event.name,
    event.data.importBatch,
    event.data.cancelledFiles,
  ]);
  expect(events).toEqual([
    ["work", "import.start", expect.any(String), undefined],
    ["work", "import.done", events[0][2], 1],
    ["work", "import.start", expect.any(String), undefined],
    ["work", "import.done", events[2][2], 0],
  ]);
  expect(events[2][2]).not.toBe(events[0][2]);
});
