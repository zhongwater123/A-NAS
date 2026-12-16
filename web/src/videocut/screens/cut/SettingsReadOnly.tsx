import type { ReactNode } from "react";

import type { Project } from "../../api/client";
import { useCatalog } from "../../app/features";
import { clock, knownLength } from "../../lib/time";
import { messages } from "../../ui/messages";
import styles from "./making.module.css";

const words = messages.makingSettings;

// CUSTOM is 自定义's style id (the contract's VideoCutSettings.style), and
// CUSTOM_SHOWN how many of the member's characters the row shows, as the
// prototype's startGen cuts them.
const CUSTOM = "custom";
const CUSTOM_SHOWN = 12;

/**
 * 生成设置 (M5-2), read only, as the prototype's #insp-wait: the song and its
 * length, the aspect, the film's length, the style and how many files, then
 * the grey line that they cannot change. Nothing here changes them. The
 * song is the one the film is made with: the catalog's, when the server put
 * it in place of an imported one found unusable (PRD v0.5 3.4). Its title
 * line shows 1200 wide and more only: narrower, the panel's head has it.
 */
export function SettingsReadOnly({ work }: { work: Project }) {
  const catalog = useCatalog().data;
  const { song, aspect, style, styleText = "" } = work.settings;
  const filmDuration = knownLength(work.settings.filmDuration);

  return (
    <section className={styles.settings} aria-label={messages.makingInspector}>
      <h2 className={styles.settingsTitle}>{messages.makingInspector}</h2>
      <dl className={styles.rows}>
        <Row name={words.song}>
          {song ? (
            <>
              <span>{song.title}</span>
              {song.duration !== undefined && (
                <span className={styles.chip}>{words.songLength(clock(song.duration))}</span>
              )}
            </>
          ) : (
            words.none
          )}
        </Row>
        <Row name={words.aspect}>{nameOf(catalog?.aspects, aspect)}</Row>
        <Row name={words.length}>
          {filmDuration !== undefined ? words.filmLength(clock(filmDuration)) : words.filmLengthPending}
        </Row>
        <Row name={words.style}>{styleLabel(style, styleText, catalog?.styles, catalog?.defaults.style)}</Row>
        <Row name={words.files}>
          <span>{work.progress.files}</span>
          <span className={styles.unit}>{words.filesUnit}</span>
        </Row>
      </dl>
      <p className={styles.note}>{words.note}</p>
    </section>
  );
}

// styleLabel is the style as the prototype shows it: a preset by its name,
// followed by the member's first words when they wrote some, which follow
// whichever style is chosen (#778; the user's decision of 12-06); 自定义
// with those words alone, or as 智能推荐 (the catalog's default) when they
// wrote none, which is how the server takes it.
function styleLabel(
  style: string,
  text: string,
  styles: { id: string; label: string }[] | undefined,
  fallback: string | undefined,
) {
  // By characters, so an emoji is never cut in two.
  const characters = Array.from(text.trim());
  const shown = characters.slice(0, CUSTOM_SHOWN).join("");
  const cut = characters.length > CUSTOM_SHOWN;
  if (style !== CUSTOM) {
    const name = nameOf(styles, style);
    return styles && characters.length > 0 ? words.preset(name, shown, cut) : name;
  }
  if (characters.length === 0) return fallback ? nameOf(styles, fallback) : words.none;
  return words.custom(shown, cut);
}

// nameOf is an aspect's or a style's name in the catalog: — until the
// catalog is read, so no id shows meanwhile; the id itself for one the
// catalog no longer has.
function nameOf(items: { id: string; label: string }[] | undefined, id: string) {
  if (!items) return words.none;
  return items.find((item) => item.id === id)?.label ?? id;
}

function Row({ name, children }: { name: string; children: ReactNode }) {
  return (
    <div className={styles.row}>
      <dt>{name}</dt>
      <dd>{children}</dd>
    </div>
  );
}
