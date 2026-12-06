import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import * as imageSearch from "./imageSearch";
import { useImageSearch } from "./useImageSearch";

afterEach(() => vi.restoreAllMocks());

it("keeps the last selection and releases images decoded after replacement or unmount", async () => {
  const file = new File(["data"], "photo.jpg", { type: "image/jpeg" });
  const decode = vi.spyOn(imageSearch, "prepareImageQuery");
  vi.spyOn(imageSearch, "pickImage").mockImplementation((pick) => pick(file));
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const setPlace = vi.fn();
  const hook = renderHook(() =>
    useImageSearch({
      caller: { userId: "me", isAdmin: false, libraries: [] },
      placeRef: { current: { kind: "timeline", libraryId: "mine" } },
      setPlace,
      setImageOver: vi.fn(),
      endDrag: vi.fn(),
      reportError: vi.fn(),
    }),
  );
  const start = (url: string) => {
    let resolve!: (value: imageSearch.ImageQuery) => void;
    decode.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      }),
    );
    hook.result.current.pickSearchImage();
    return () => resolve({ key: url, name: file.name, blob: file, url, width: 1, height: 1 });
  };
  const finishOld = start("blob:old");
  const finishNew = start("blob:new");
  finishNew();
  await waitFor(() => expect(setPlace).toHaveBeenCalledOnce());
  finishOld();
  await waitFor(() => expect(revoke).toHaveBeenCalledWith("blob:old"));
  const finishLate = start("blob:late");
  hook.unmount();
  finishLate();
  await waitFor(() => expect(revoke).toHaveBeenCalledWith("blob:late"));
  // A picker that answers after the window closed starts nothing.
  start("blob:after")();
  await waitFor(() => expect(revoke).toHaveBeenCalledWith("blob:after"));
  expect(revoke).toHaveBeenCalledWith("blob:new");
  expect(setPlace).toHaveBeenCalledOnce();
  expect(setPlace.mock.calls[0][0].query.url).toBe("blob:new");
});
