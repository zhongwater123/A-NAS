import type { PinyinMatch } from "./library";

// loadPinyin loads pinyin-pro on first search and returns a matcher for full
// pinyin ("zhoujielun", "zhoujie", "jielun") and initials ("zjl"). Each text's
// pinyin is worked out once, since titles, artists and albums repeat across
// searches.
//
// Full pinyin must start where a syllable starts: "ip" is in "cipan" (磁盘)
// and "xiping" (息屏) but spells neither, and settings answered "IP" with
// them. pinyin-pro's own match() gets this right too, but works the pinyin
// out again on every call: 350–400 ms for a 20,000-track library per
// keystroke on the development machine, against 3–5 ms here.
export async function loadPinyin(): Promise<PinyinMatch> {
  const { pinyin } = await import("pinyin-pro");
  // starts holds where each syllable begins in full. A few numbers in an
  // array cost a fraction of a Set's memory across a large library.
  const cache = new Map<string, { full: string; initials: string; starts: number[] }>();
  return (text, query) => {
    let entry = cache.get(text);
    if (!entry) {
      const syllables = (pinyin(text, { toneType: "none", type: "array", v: true }) as string[])
        .map((syllable) => syllable.toLocaleLowerCase("zh-CN").replace(/\s+/g, ""))
        .filter(Boolean);
      const starts: number[] = [];
      let offset = 0;
      for (const syllable of syllables) {
        starts.push(offset);
        offset += syllable.length;
      }
      entry = { full: syllables.join(""), initials: syllables.map((syllable) => syllable[0]).join(""), starts };
      cache.set(text, entry);
    }
    if (entry.initials.includes(query)) return true;
    for (let at = entry.full.indexOf(query); at !== -1; at = entry.full.indexOf(query, at + 1))
      if (entry.starts.includes(at)) return true;
    return false;
  };
}
