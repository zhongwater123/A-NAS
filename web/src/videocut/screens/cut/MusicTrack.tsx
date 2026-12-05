// 音乐轴 (M6-4): the whole film's song, its parts' bounds and the playhead;
// it cannot be clicked. While the film is being made it is drawn from the
// song, with no playhead: nothing plays yet.
import { useCut } from "../../app/cutStore";
import { useSongStructure, useTimeline } from "../../app/features";
import { messages } from "../../ui/messages";
import styles from "./tracks.module.css";

const percent = (t: number, length: number) => `${length > 0 ? (t / length) * 100 : 0}%`;

/**
 * energy is the song's loudness over the film, sampled at even steps
 * (0–1), for the grey area: the contract has none yet (#842 adds
 * VideoCutSongStructure.energy), and the track is drawn without it.
 */
export function MusicTrack({
  workId,
  making,
  energy,
}: {
  workId: string;
  making: boolean;
  energy?: readonly number[];
}) {
  const song = useSongStructure(workId, making);
  const timeline = useTimeline(workId, false);
  const parts = (making ? song.data?.parts : timeline.data?.parts) ?? [];
  const length = (making ? undefined : timeline.data?.duration) ?? parts.at(-1)?.end ?? 0;
  return (
    <section className={styles.music} aria-label={messages.musicTrack}>
      <span className={styles.musicLabel} aria-hidden>
        {messages.musicTrack}
      </span>
      <div className={styles.axis}>
        {energy && energy.length > 1 && (
          <svg
            className={styles.energy}
            viewBox={`0 0 ${energy.length - 1} 1`}
            preserveAspectRatio="none"
            aria-hidden
            data-energy
          >
            <polygon points={["0,1", ...energy.map((e, i) => `${i},${1 - e}`), `${energy.length - 1},1`].join(" ")} />
          </svg>
        )}
        {parts.slice(1).map((part) => (
          <span key={part.index} className={styles.boundary} style={{ left: percent(part.start, length) }} data-bound />
        ))}
        {!making && <Playhead length={length} />}
      </div>
    </section>
  );
}

function Playhead({ length }: { length: number }) {
  const left = useCut((state) => percent(Math.min(state.playhead, length), length));
  return <span className={styles.musicPlayhead} style={{ left }} data-playhead aria-hidden />;
}
