import { readFileSync } from "node:fs";
import { join } from "node:path";
import { brotliCompressSync } from "node:zlib";

import { entry, firstLoad, validators } from "./first-load.js";

const notices = ["src/family/FamilyNotices.tsx", "src/todos/TodoNotices.tsx", "src/cloak/CloakNotices.tsx"];
const scenarios = [
  ["构建预算", []],
  ["空桌面（含家庭、待办、斗篷提醒）", notices],
  ["空桌面与伙伴（含空闲加载）", [...notices, "src/companion/petCard.tsx"]],
];

const [baseDist, mergedDist] = process.argv.slice(2);
const readManifest = (dist) => JSON.parse(readFileSync(join(dist, ".vite/manifest.json"), "utf8"));
const baseManifest = readManifest(baseDist);
// A PR may add an entry its base does not have yet. The merged build must have them all.
const added = [...new Set(scenarios.flatMap(([, entries]) => entries))].filter((key) => !baseManifest[key]);

// The production budget uses Brotli quality 11, Node's default.
function measure(dist, manifest, without = []) {
  const sizes = new Map();
  function measureFiles(js) {
    let bytes = 0;
    for (const file of js) {
      if (!sizes.has(file)) sizes.set(file, brotliCompressSync(readFileSync(join(dist, file))).length);
      bytes += sizes.get(file);
    }
    return { bytes, count: js.length };
  }
  const budget = firstLoad(manifest).js;
  const main = manifest[entry].file;
  const checks = manifest[validators].file;
  return [
    ...scenarios.map(([, entries]) =>
      measureFiles(
        firstLoad(
          manifest,
          entries.filter((key) => !without.includes(key)),
        ).js,
      ),
    ),
    measureFiles([main]),
    measureFiles([checks]),
    measureFiles(budget.filter((file) => file !== main && file !== checks)),
  ];
}

const kb = (bytes) => (bytes / 1000).toFixed(2);
const before = measure(baseDist, baseManifest, added);
const after = measure(mergedDist, readManifest(mergedDist));
console.log("### 首屏 JavaScript（Brotli，kB）");
console.log("| 场景 | 基线 | 合并后 | 变化 | JS 文件数 |");
console.log("| --- | ---: | ---: | ---: | ---: |");
const labels = [
  ...scenarios.map(([name]) => name),
  "↳ 预算内 · 入口",
  "↳ 预算内 · 响应校验",
  "↳ 预算内 · 其余共享代码",
];
for (const [index, name] of labels.entries()) {
  const a = before[index];
  const b = after[index];
  const change = b.bytes - a.bytes;
  const delta = (change > 0 ? "+" : "") + kb(change);
  console.log(`| ${name} | ${kb(a.bytes)} | ${kb(b.bytes)} | ${delta} | ${a.count} → ${b.count} |`);
}
if (added.length) console.log(`\n基线里还没有、按 0 计：${added.join("、")}。`);
console.log("\n前三行按 Vite 清单估算各场景总量，末三行拆解第一行。空桌面仅供观察，不含剪辑提醒、本机屏保和媒体资源。");
