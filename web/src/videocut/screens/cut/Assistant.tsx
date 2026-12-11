// AI 助手 (M8-1): the greeting, the conversation of this opening of the page
// (useCutStore's chat, so turning to 分镜 and back loses nothing), 针对第 N 镜
// while a shot is selected, and the box. One sentence at a time: the box is
// closed, 处理中…, while its reply is awaited (as the prototype does: no
// 搜索中… in the conversation, 用户 12-04), while an
// edit is being made, and while the film exports. It stays open while
// searching does not work: those replies say so (search_unavailable).
import { ArrowUp, X } from "lucide-react";
import { type FormEvent, useEffect, useRef, useState } from "react";

import { awaitingReply, type ChatEntry, select, useCut, useCutStore } from "../../app/cutStore";
import { useAssistant, useAssistantWarm, useTimeline } from "../../app/features";
import { shotAt } from "../../app/player";
import { messages } from "../../ui/messages";
import styles from "./cut.module.css";
import { Reply } from "./Reply";

// MAX_SENTENCE is the contract's longest sentence: the box cuts a longer one, saying nothing.
const MAX_SENTENCE = 500;

// A shot the sentence names, 第 3 镜, 第三个镜头: the model cannot name the
// shot it answers about (shot_info takes the slot the page sends, the user's
// decision of 12-05), so the page reads it (#952 c: 第 3 个镜头 was answered
// of the selected shot 1).
// The pattern and the numbers are internal/media/naming.go's chineseEpisode
// and chineseNumber, with 镜 for 集.
const NAMED_SHOT = /第\s*(?:([0-9]+)|([零〇一二两三四五六七八九十百]+))\s*个?\s*镜/;
const DIGITS: Record<string, number> = {
  零: 0,
  〇: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};

// chineseNumber reads 三, 十二, 二十, 一百零五: only the characters NAMED_SHOT takes.
function chineseNumber(text: string): number {
  let total = 0;
  let digit = 0;
  for (const c of text) {
    if (c === "十" || c === "百") {
      total += (digit || 1) * (c === "十" ? 10 : 100);
      digit = 0;
    } else digit = DIGITS[c];
  }
  return total + digit;
}

// namedShot is the shot of 1 to count the sentence names, or undefined.
export function namedShot(text: string, count: number): number | undefined {
  const named = NAMED_SHOT.exec(text);
  if (!named) return undefined;
  const n = named[1] ? Number(named[1]) : chineseNumber(named[2]);
  return n >= 1 && n <= count ? n : undefined;
}

export function Assistant({ workId, tag = messages.chat.defaultTag }: { workId: string; tag?: string }) {
  const store = useCutStore();
  const chat = useCut((state) => state.chat);
  const selected = useCut((state) => state.selectedSlot);
  const awaiting = useCut(awaitingReply);
  const editing = useCut((state) => state.busy);
  const exporting = useCut((state) => state.mode === "exporting");
  const shots = useTimeline(workId, false).data?.shots;
  const { send } = useAssistant(workId);
  const warm = useAssistantWarm(workId);
  const [text, setText] = useState("");
  const closed = exporting || editing || awaiting;

  // The conversation shows its latest line.
  const log = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [chat, awaiting]);

  // The box had the focus when the sentence went, and lost it only by greying:
  // it has it again once the box opens. Focus the member put elsewhere stays.
  const box = useRef<HTMLInputElement>(null);
  const refocus = useRef(false);
  useEffect(() => {
    if (closed || !refocus.current) return;
    refocus.current = false;
    if (document.activeElement === document.body || document.activeElement === null) box.current?.focus();
  }, [closed]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    // Cut by characters, not UTF-16 units, so no emoji is cut in half.
    const said = Array.from(text.trim()).slice(0, MAX_SENTENCE).join("");
    if (!said || closed) return;
    setText("");
    refocus.current = document.activeElement === box.current;
    // The shot asked about (M8-5): the one the sentence names, else the
    // selected one, or the one under the playhead as it is sent.
    const { selectedSlot, playhead } = store.get();
    const slot = namedShot(said, shots?.length ?? 0) ?? selectedSlot ?? shotAt(shots, playhead)?.slot;
    // A failure is in the conversation already (useAssistant).
    void send(slot === undefined ? { text: said } : { text: said, slot }).catch(() => undefined);
  };

  return (
    <section className={styles.assistant} aria-label={messages.assistant}>
      <h2>{messages.chat.title}</h2>
      <div ref={log} className={styles.log} role="log" aria-label={messages.chat.log}>
        <p className={styles.line}>{messages.chat.greeting(tag)}</p>
        {chat.map((entry, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: the conversation only grows at its end
          <Line key={i} workId={workId} tag={tag} entry={entry} />
        ))}
      </div>
      {selected !== null && (
        <p className={styles.target}>
          <span>{messages.chat.target(selected)}</span>
          <button
            type="button"
            className={styles.icon}
            title={messages.chat.untarget}
            aria-label={messages.chat.untarget}
            disabled={editing || exporting}
            onClick={() => store.set(select(null))}
          >
            <X size={12} />
          </button>
        </p>
      )}
      <form className={styles.box} onSubmit={submit}>
        <input
          ref={box}
          aria-label={messages.chat.input}
          placeholder={
            exporting
              ? messages.chat.exportingPlaceholder
              : closed
                ? messages.chat.waitingPlaceholder
                : messages.chat.placeholder
          }
          maxLength={MAX_SENTENCE}
          value={text}
          disabled={closed}
          onChange={(event) => setText(event.target.value)}
          onFocus={warm}
        />
        <button
          type="submit"
          className={styles.icon}
          title={messages.chat.send}
          aria-label={messages.chat.send}
          disabled={closed}
        >
          <ArrowUp size={16} />
        </button>
      </form>
    </section>
  );
}

// Line is one line of the conversation: the member's, right aligned; a
// reply with its 赞 and 踩; or why no reply came, which has none to rate.
function Line({ workId, tag, entry }: { workId: string; tag: string; entry: ChatEntry }) {
  if (entry.from === "member") return <p className={styles.said}>{entry.text}</p>;
  if ("reply" in entry) return <Reply workId={workId} tag={tag} reply={entry.reply} rating={entry.rating} />;
  return <p className={styles.line}>{entry.failed}</p>;
}
