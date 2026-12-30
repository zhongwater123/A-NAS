import { renderHook, waitFor } from "@testing-library/react";
import { HttpResponse } from "msw";
import { expect, it } from "vitest";

import { entry } from "../test/handlers/files";
import { http, server } from "../test/server";
import { usePickerEntries, visibleFolders } from "./usePickerEntries";

it("clears the loading error when another space opens and reads the failed folder again on return", async () => {
  let attempts = 0;
  server.use(
    http.get("/api/v1/spaces/{spaceId}/entries", ({ params, response }) => {
      if (params.spaceId === "a" && ++attempts === 1) return response.untyped(HttpResponse.error());
      return response(200).json({
        items: [
          entry("photo.jpg"),
          entry(".hidden", { kind: "directory" }),
          entry(params.spaceId, { kind: "directory", spaceId: params.spaceId }),
        ],
      });
    }),
  );
  const { result, rerender } = renderHook((space) => usePickerEntries(space, "", visibleFolders), {
    initialProps: "a",
  });
  await waitFor(() => expect(result.current.isError).toBe(true));
  rerender("b");
  await waitFor(() => expect(result.current.data?.map((item) => item.name)).toEqual(["b"]));
  expect(result.current.isError).toBe(false);
  rerender("a");
  expect(result.current.data).toBeUndefined();
  await waitFor(() => expect(result.current.data?.map((item) => item.name)).toEqual(["a"]));
  expect(attempts).toBe(2);
});
