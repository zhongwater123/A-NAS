import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

// videocut/app/ only binds what videocut/model/ defines: no engine classes
// in it (docs/specs/videocut-web-layers.md, step 5). Oxlint has no rule
// that bans a syntax, so this reads the sources; fetch and timers are
// Oxlint's (no-restricted-globals in web/.oxlintrc.json).
const folder = import.meta.dirname;
const products = readdirSync(folder).filter((name) => /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name));

it("reads the folder's product files", () => {
  expect(products).toContain("player.ts");
});

it.each(products)("%s declares no class", (name) => {
  const source = readFileSync(join(folder, name), "utf8");
  expect(source).not.toMatch(/^\s*(export\s+)?(default\s+)?(abstract\s+)?class\s/m);
  expect(source).not.toMatch(/=\s*class[\s{]/);
});
