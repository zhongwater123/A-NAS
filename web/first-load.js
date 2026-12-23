export const entry = "index.html";
export const validators = "src/api.validators.generated.ts";

// Additional entry points describe a scenario, not every dynamic import.
// Walk only static dependencies below each one, counting shared files once.
export function firstLoad(manifest, additional = []) {
  const keys = new Set([entry, validators, ...additional]);
  const js = new Set();
  const css = new Set();
  for (const key of keys) {
    const chunk = manifest[key];
    if (!chunk) throw new Error(`${key} is not in Vite's manifest`);
    js.add(chunk.file);
    for (const file of chunk.css ?? []) css.add(file);
    for (const imported of chunk.imports ?? []) keys.add(imported);
  }
  return { js: [...js], css: [...css] };
}
