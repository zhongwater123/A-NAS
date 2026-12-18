import { readdirSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { expect, it } from "vitest";

// videocut/app/ only binds what videocut/model/ defines, one ViewModel a
// screen (docs/specs/videocut-web-layers.md, steps 5 and 6). Oxlint has no
// rule that bans a syntax, and its patterns cannot say "every folder but
// these" (no lookahead), so this reads the sources: no engine classes; the
// product files only in a screen's folder or shell/; shell/ reaching no
// screen, and no screen another. fetch and timers are Oxlint's
// (no-restricted-globals), and so is what screens/ takes of app/
// (no-restricted-imports in web/.oxlintrc.json).
const app = import.meta.dirname;
const FOLDERS = ["shell", "start", "prepare", "cut"];
const isProduct = (path: string) => /\.tsx?$/.test(path) && !/\.test\.tsx?$/.test(path);
const products = readdirSync(app, { recursive: true, encoding: "utf8" }).filter(isProduct).sort();
const read = (path: string) => readFileSync(join(app, path), "utf8");

it("reads the folders' product files", () => {
  expect(products).toContain(join("cut", "player.ts"));
});

it("keeps every product file in a screen's folder or shell/", () => {
  const astray = products.filter((path) => {
    const parts = path.split(sep);
    return parts.length !== 2 || !FOLDERS.includes(parts[0]);
  });
  expect(astray).toEqual([]);
});

it.each(products)("%s declares no class", (path) => {
  const source = read(path);
  expect(source).not.toMatch(/^\s*(export\s+)?(default\s+)?(abstract\s+)?class\s/m);
  expect(source).not.toMatch(/=\s*class[\s{]/);
});

it.each(products)("%s reaches no other screen", (path) => {
  const [folder] = path.split(sep);
  const reached = Array.from(read(path).matchAll(/from\s+["']\.\.\/(\w+)(?:\/[^"']*)?["']/g), (match) => match[1]);
  // shell/ reaches none of the screens; a screen reaches shell/ and itself.
  expect(reached.filter((to) => FOLDERS.includes(to) && to !== "shell" && to !== folder)).toEqual([]);
});
