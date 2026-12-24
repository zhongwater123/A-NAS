// The size of what the browser downloads before the desktop or the sign-in
// page shows, compressed with Brotli as size-limit measures it: the chunks
// index.html loads with every chunk they import and the styles of all of
// them, read from Vite's manifest, and the response validators, which every
// visit downloads at once beside the first requests (src/api/client.ts).
// Windows load their own code when first opened and are not counted.
// `npm run build` fails above a limit; raise one only for something every
// visit needs, and say why in the pull request (docs/architecture/web-desktop.md).
import { readFileSync } from "node:fs";

import { firstLoad } from "./first-load.js";

const dist = "../internal/webui/dist";
const { js, css } = firstLoad(JSON.parse(readFileSync(`${dist}/.vite/manifest.json`, "utf8")));
const files = (names) => names.map((name) => `${dist}/${name}`);

export default [
  { name: "First load: JavaScript", path: files(js), limit: "200 kB" },
  { name: "First load: CSS", path: files(css), limit: "16.5 kB" },
];
