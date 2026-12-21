// Concurrency for the desktop-level work (桌面级, docs/architecture/videocut-center.md
// 资源分级): reading files in the browser (model/localImport.ts). No React.

// pool runs at most parallel tasks at once, with foreground work first. A finished
// task hands its place straight to the next waiting one, so a new call
// cannot take it in between and run one too many. Written here rather than
// taken from a library: it is these lines, and the page needs nothing more.
export function pool(parallel: number) {
  let running = 0;
  const waiting: { next: () => void; foreground?: () => boolean }[] = [];
  return async function run<T>(task: () => Promise<T>, foreground?: () => boolean): Promise<T> {
    if (running < parallel) running += 1;
    else await new Promise<void>((next) => waiting.push({ next, foreground }));
    try {
      return await task();
    } finally {
      const first = waiting.findIndex((item) => item.foreground?.());
      const [next] = waiting.splice(Math.max(0, first), 1);
      if (next) next.next();
      else running -= 1;
    }
  };
}

/**
 * Reading files in the browser: 4 at a time, for the desktop-level files (桌面级, localImport.ts).
 * The desktop-level Venus upload (venusUpload.ts) goes one file at a time.
 */
export const importPool = pool(4);
