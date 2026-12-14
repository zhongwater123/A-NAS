// 分镜 (M7): the selected shot, its in point (M7-2), its candidates (M7-1),
// 添加素材 (M7-4) and 删除 (M7-3). M7-1 is the sample the other operations
// follow: read through a capability (useCandidates), change through
// useEditor, and leave the lock, the replay and the toast to them.
import { X } from "lucide-react";

import { select, useCut, useCutStore } from "../../app/cutStore";
import { useEditor } from "../../app/editor";
import { useCandidates, useTimeline } from "../../app/features";
import { frameURL } from "../../app/media";
import { partName } from "../../app/parts";
import { clock, duration } from "../../lib/time";
import { ActionButton } from "../../ui/ActionButton";
import { Empty } from "../../ui/Empty";
import { messages } from "../../ui/messages";
import { AddFootage } from "./AddFootage";
import styles from "./cut.module.css";
import { DeleteShot } from "./DeleteShot";
import { InPoint } from "./InPoint";

export function ThisShot({ workId, slot }: { workId: string; slot: number }) {
  const store = useCutStore();
  const locked = useCut((state) => state.busy || state.mode === "exporting");
  const timeline = useTimeline(workId, false).data;
  const shot = timeline?.shots.find((s) => s.slot === slot);
  if (!shot) return null;
  const found = timeline?.parts.find((p) => p.index === shot.part);
  const part = found && timeline ? partName(found, timeline.parts) : "";
  return (
    <section className={styles.thisShot} aria-label={messages.thisShot}>
      {/* The prototype's .clip-sub: 镜头 N · the part, and × as 助手's 针对第 N 镜 has. */}
      <div className={styles.shotHead}>
        <h2>
          {messages.shot(slot)}
          {part && <span>{messages.shotPart(part)}</span>}
        </h2>
        <button
          type="button"
          className={styles.icon}
          title={messages.chat.untarget}
          aria-label={messages.chat.untarget}
          disabled={locked}
          onClick={() => store.set(select(null))}
        >
          <X size={12} aria-hidden="true" />
        </button>
      </div>
      <img className={styles.still} src={frameURL(workId, shot.assetId, shot.from)} alt="" />
      <p className={styles.facts}>
        <span>{`${clock(shot.start)}–${clock(shot.end)}`}</span>
        <span>{duration(shot.end - shot.start)}</span>
        <span>{messages.bars(shot.bars)}</span>
      </p>
      {/* The prototype's order: the in point, the candidates, 添加素材, 删除. */}
      <InPoint workId={workId} shot={shot} />
      <Candidates workId={workId} slot={slot} />
      <AddFootage workId={workId} slot={slot} part={part} />
      <DeleteShot workId={workId} slot={slot} />
    </section>
  );
}

// Candidates (M7-1): at most six beats the slot could take; one click
// replaces the shot. ActionButton greys them while an edit is made, the
// film exports, or for the sample; nothing here says why (PRD A.5: greyed
// only; an export says so in the top bar, PRD M9-2).
function Candidates({ workId, slot }: { workId: string; slot: number }) {
  const candidates = useCandidates(workId, slot);
  const editor = useEditor(workId);
  const items = candidates.data?.items;
  return (
    <section aria-label={messages.candidates} className={styles.candidates}>
      <h3>{messages.candidates}</h3>
      {candidates.isPending && <p className={styles.facts}>{messages.loading}</p>}
      {candidates.isError && (
        <Empty
          text={messages.candidatesFailed}
          action={
            <button type="button" onClick={() => void candidates.refetch()}>
              {messages.retry}
            </button>
          }
        />
      )}
      {items?.length === 0 && <NoCandidates />}
      <div className={styles.candidateGrid}>
        {items?.map((candidate, i) => (
          <ActionButton
            key={candidate.beat}
            className={styles.candidate}
            aria-label={messages.candidate(i + 1)}
            onClick={() => void editor.replace(slot, candidate.beat)}
          >
            <img src={frameURL(workId, candidate.assetId, candidate.from)} alt="" />
            <span>{duration(candidate.duration)}</span>
          </ActionButton>
        ))}
      </div>
    </section>
  );
}

// NoCandidates: no candidate left, in the prototype's words, its 搜索 a
// link to 助手 (the selection stays). Putting focus in 助手's input is
// M8's, once it is there.
function NoCandidates() {
  const store = useCutStore();
  const { before, search, after } = messages.noCandidates;
  return (
    <p className={styles.noCandidates}>
      {before}
      <button type="button" className={styles.link} onClick={() => store.set({ inspectorTab: "assistant" })}>
        {search}
      </button>
      {after}
    </p>
  );
}
