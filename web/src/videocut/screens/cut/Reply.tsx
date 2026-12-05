// One of the assistant's replies (M8-1): one form only, plain words and no
// button. The server sends what the reply is (its kind and category, the
// facts of a shot, the beats found); the sentence is the page's, word for
// word from PRD appendix A.3 (ui/messages/cut.ts), with {标签} filled in.
// Under each reply, its 赞 and 踩 (M8-7).
import type { AssistantReply } from "../../api/client";
import { useCut, useCutStore } from "../../app/cutStore";
import { dragCandidate } from "../../app/drag";
import { useEditor } from "../../app/editor";
import { frameURL } from "../../app/media";
import { trackPick } from "../../app/track";
import { duration } from "../../lib/time";
import { ActionButton } from "../../ui/ActionButton";
import { useActionLock } from "../../ui/lock";
import { messages } from "../../ui/messages";
import { useToast } from "../../ui/Toast";
import styles from "./cut.module.css";
import { Rating } from "./Rating";

const { chat } = messages;

export function Reply({
  workId,
  tag,
  reply,
  rating,
}: {
  workId: string;
  tag: string;
  reply: AssistantReply;
  rating?: "up" | "down";
}) {
  const group = reply.kind === "results" ? reply.group : undefined;
  return (
    <article className={styles.reply}>
      {group ? <Results workId={workId} group={group} /> : <p className={styles.line}>{sentenceOf(reply, tag)}</p>}
      <Rating workId={workId} messageId={reply.id} rating={rating} />
    </article>
  );
}

type Group = NonNullable<AssistantReply["group"]>;

// sentenceOf is a reply's one sentence (M8-5, M8-6, A.3). A reply the page
// cannot write, as a category it does not know, is not understood (兜底),
// the reply M8-6 gives whatever it cannot be sure of.
export function sentenceOf(reply: AssistantReply, tag: string): string {
  const fallback = chat.fallback(tag);
  switch (reply.kind) {
    case "results":
    case "none_found":
      return chat.noneFound;
    case "search_unavailable":
      return chat.searchUnavailable;
    case "answer":
      return (reply.answer && answerOf(reply.answer)) || fallback;
    case "unsupported": {
      if (reply.category === "effect") return reply.effect ? chat.notInFirst(chat.effects[reply.effect]) : fallback;
      const topic = reply.category && reply.category in chat.topics ? reply.category : undefined;
      if (topic) return chat.notInFirst(chat.topics[topic as keyof typeof chat.topics]);
      const said = reply.category && reply.category in chat.unsupported ? reply.category : undefined;
      return said ? chat.unsupported[said as keyof typeof chat.unsupported](tag) : fallback;
    }
    case "guide": {
      const where = reply.category && reply.category in chat.guide ? reply.category : undefined;
      return where ? chat.guide[where as keyof typeof chat.guide] : fallback;
    }
    default:
      return fallback;
  }
}

const takenFormat = new Intl.DateTimeFormat("zh-CN", {
  month: "numeric",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

// answerOf is M8-5's sentence: 第 N 镜, when it was taken (the browser's own
// time), how long its video is, and with a description of the picture, its
// size, its orientation and the description. Without one, only the date and
// the length (PRD M8-5). With no fact at all, there is no sentence: undefined.
function answerOf(answer: NonNullable<AssistantReply["answer"]>): string | undefined {
  const facts: string[] = [];
  if (answer.takenAt) {
    const part = (type: Intl.DateTimeFormatPartTypes, parts: Intl.DateTimeFormatPart[]) =>
      parts.find((p) => p.type === type)?.value ?? "";
    const parts = takenFormat.formatToParts(new Date(answer.takenAt));
    facts.push(
      chat.takenAt(part("month", parts), part("day", parts), `${part("hour", parts)}:${part("minute", parts)}`),
    );
  }
  // Whole seconds, as the PRD writes them; a video under a second keeps its tenths, never 0 秒.
  const length = answer.sourceDuration;
  if (length !== undefined)
    facts.push(chat.sourceLength(length < 1 ? Math.max(0.1, Math.round(length * 10) / 10) : Math.round(length)));
  if (answer.description) {
    const { width, height } = answer;
    if (width && height) {
      facts.push(chat.picture(Math.min(width, height), width === height ? undefined : width > height));
    }
    facts.push(chat.shows(answer.description));
  }
  return facts.length > 0 ? chat.answer(answer.slot, facts) : undefined;
}

// Results is a group of beats found (M8-2): its keyword and how many, at
// most six. With a shot selected a click replaces it, as a candidate of 分镜
// does (M7-1), around the frame the search hit; with none, a click says to
// drag. Dragged onto a shot card, one replaces that shot (ShotTrack). A
// group asked for one shot replaces the one selected when it is clicked
// (待产品确认). While the film cannot be edited (the sample, an edit being
// made, 导出中) they are grey and cannot be dragged.
function Results({ workId, group }: { workId: string; group: Group }) {
  const store = useCutStore();
  const toast = useToast();
  const editor = useEditor(workId);
  const locked = useActionLock();
  const selected = useCut((state) => state.selectedSlot);
  const { title, items } = group;
  return (
    <section className={styles.results} aria-label={chat.group(title, items.length)}>
      <p className={styles.groupHead}>
        <span>{chat.group(title, items.length)}</span>
        <span className={styles.hint}>{selected === null ? chat.dragToReplace : chat.clickToReplace(selected)}</span>
      </p>
      <div className={styles.candidateGrid}>
        {items.map((item, i) => (
          <ActionButton
            key={item.beat}
            className={styles.candidate}
            aria-label={chat.result(i + 1)}
            draggable={!locked}
            onDragStart={(event) =>
              dragCandidate(
                event.dataTransfer,
                item.at === undefined
                  ? { beat: item.beat, from: "search" }
                  : { beat: item.beat, at: item.at, from: "search" },
              )
            }
            onClick={() => {
              const slot = store.get().selectedSlot;
              if (slot === null) return toast(chat.dragHint);
              void editor.replace(slot, item.beat, item.at).then((made) => made && trackPick(workId, item.beat, slot));
            }}
          >
            <img src={frameURL(workId, item.assetId, item.at ?? item.from)} alt="" draggable={false} />
            <span>{duration(item.duration)}</span>
          </ActionButton>
        ))}
      </div>
    </section>
  );
}
