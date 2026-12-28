import type { DesktopApp } from "./DesktopGrid";

const normalize = (value: string) => value.normalize("NFKC").toLocaleLowerCase("zh-CN");

// searchApps returns the apps that match every word of the query, best first,
// since Enter opens the first one. Rank by the strongest match (prefix,
// substring, keyword), then by total score, then by desktop order.
export function searchApps(apps: DesktopApp[], query: string): DesktopApp[] {
  const words = new Set(normalize(query).split(/\s+/).filter(Boolean));
  return apps
    .map((app) => {
      const name = normalize(app.label);
      const keywords = normalize(`${app.id} ${app.keywords ?? ""}`);
      let best = 0;
      let score = 0;
      for (const word of words) {
        const weight = name.startsWith(word) ? 3 : name.includes(word) ? 2 : keywords.includes(word) ? 1 : 0;
        if (!weight) return { app, best: 0, score: 0 };
        best = Math.max(best, weight);
        score += weight;
      }
      return { app, best, score };
    })
    .filter((match) => match.score > 0)
    .sort((left, right) => right.best - left.best || right.score - left.score)
    .map((match) => match.app);
}
