import type { DesktopApp } from "./DesktopGrid";

const normalize = (value: string) => value.normalize("NFKC").toLocaleLowerCase("zh-CN");

// searchApps returns the apps that match every word of the query, best first,
// since Enter opens the first one: a name that starts with a word counts more
// than one that holds it, and both more than a keyword. Apps that match alike
// keep the order they come in, the user's own order of the desktop icons.
export function searchApps(apps: DesktopApp[], query: string): DesktopApp[] {
  const words = normalize(query).split(/\s+/).filter(Boolean);
  return apps
    .map((app) => {
      const name = normalize(app.label);
      const keywords = normalize(`${app.id} ${app.keywords ?? ""}`);
      const scores = words.map((word) =>
        name.startsWith(word) ? 3 : name.includes(word) ? 2 : keywords.includes(word) ? 1 : 0,
      );
      return { app, score: scores.includes(0) ? 0 : scores.reduce<number>((sum, score) => sum + score, 0) };
    })
    .filter((match) => match.score > 0)
    .sort((left, right) => right.score - left.score)
    .map((match) => match.app);
}
