// The tags suggested above a shot's candidates, and the words that stand for
// them (docs/specs/venus-candidate-tags.md, 搜大词): VideoCut's own list.
import words from "../../../../internal/videocut/domain/venustags.json";

/** The tag a search's text names, by its name or a synonym and nothing else; undefined for any other text. */
export function tagNamed(text: string): string | undefined {
  const word = text.trim();
  if (word === words.best) return word;
  return words.tags.find((tag) => tag.name === word || (tag.synonyms as string[]).includes(word))?.name;
}
