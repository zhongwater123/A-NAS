import { expect, it } from "vitest";

import { firstLoad } from "./first-load.js";

const manifest = {
  "index.html": { file: "main.js", imports: ["shared"], dynamicImports: ["window", "notice"], css: ["shell.css"] },
  "src/api.validators.generated.ts": { file: "checks.js", imports: ["shared"] },
  shared: { file: "shared.js", imports: ["index.html"], css: ["shell.css", "shared.css"] },
  notice: { file: "notice.js", imports: ["shared"] },
  window: { file: "window.js" },
};

it("counts the eager validators and shared files once, without other dynamic imports", () => {
  expect(firstLoad(manifest)).toEqual({
    js: ["main.js", "checks.js", "shared.js"],
    css: ["shell.css", "shared.css"],
  });
  expect(firstLoad(manifest, ["notice"]).js).toEqual(["main.js", "checks.js", "notice.js", "shared.js"]);
});

it("exposes renamed or missing entries instead of reporting a spurious reduction", () => {
  expect(() => firstLoad(manifest, ["missing"])).toThrow("missing");
});
