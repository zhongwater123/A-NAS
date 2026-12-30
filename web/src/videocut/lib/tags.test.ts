import { expect, it } from "vitest";

import sample from "../../../../internal/videocut/domain/testdata/venus-tags.json";
import { tagNamed } from "./tags";

// VideoCut's own test reads the same sample (internal/videocut/domain/venustags_test.go).
it("takes a search for a tag only when it is its name or a synonym", () => {
  for (const { text, tag } of sample.searches) expect([text, tagNamed(text)]).toEqual([text, tag]);
});
