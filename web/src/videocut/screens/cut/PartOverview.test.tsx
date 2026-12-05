import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";

import { http, server } from "../../../test/server";
import { VenusFake } from "../../mocks/fake";
import { videocutHandlers } from "../../mocks/handlers";
import { messages } from "../../ui/messages";
import { VideoCutPanel } from "../../VideoCutPanel";
import { anchorsLeftOut } from "./PartOverview";

// 段落总览与换序 (M6-3) on the stand-ins: the blocks, a click turning the shot
// track, and a block dragged onto another swapping their shots.
let fake: VenusFake;
let workId: string;

beforeEach(() => {
  fake = new VenusFake();
  server.use(...videocutHandlers(fake, http));
  workId = fake.made("k", [
    { name: "a.mp4", size: 1000, modifiedAt: "2026-11-20T08:00:00Z", read: true, duration: 8 },
  ]).id;
});

async function openFilm() {
  render(<VideoCutPanel poll={30} />);
  await userEvent.click(await screen.findByRole("button", { name: fake.project(workId).name }));
  await screen.findByRole("button", { name: messages.shot(1) });
  return screen.getByRole("region", { name: messages.parts });
}

// A drag as jsdom can carry it: the data set at dragstart, read at drop.
function dataTransfer() {
  const data = new Map<string, string>();
  return {
    get types() {
      return Array.from(data.keys());
    },
    setData: (type: string, value: string) => void data.set(type, value),
    getData: (type: string) => data.get(type) ?? "",
    effectAllowed: "none",
    dropEffect: "none",
  };
}

function drag(from: HTMLElement, to: HTMLElement) {
  const carried = dataTransfer();
  fireEvent.dragStart(from, { dataTransfer: carried });
  fireEvent.dragEnter(to, { dataTransfer: carried });
  fireEvent.dragOver(to, { dataTransfer: carried });
  return { carried, drop: () => fireEvent.drop(to, { dataTransfer: carried }) };
}

// anchorsOf is the slots in part index whose shots were changed by the member.
const anchorsOf = (index: number) =>
  fake
    .timeline(workId)
    .shots.filter((s) => s.part === index && s.anchor)
    .map((s) => s.beat);

describe("段落总览 (M6-3)", () => {
  it("shows each part with its name and length, the current one marked; a click turns the shot track", async () => {
    const parts = await openFilm();
    const blocks = within(parts).getAllByRole("button");
    expect(blocks.map((b) => b.getAttribute("aria-label"))).toEqual(["前奏", "主歌", "副歌", "尾奏"]);
    expect(within(blocks[2]).getByText("0:12")).toBeInTheDocument();
    expect(blocks[0]).toHaveAttribute("aria-current", "true");
    // The hint is on the right of the shot track's tool row (the prototype's line 519).
    const hint = within(screen.getByRole("region", { name: messages.shotTrack })).getByText(messages.dragPartsHint);
    expect(hint.parentElement?.lastElementChild).toBe(hint);

    await userEvent.click(blocks[2]);
    expect(blocks[2]).toHaveAttribute("aria-current", "true");
    // The shot track shows 副歌's cards, and the playhead is at its start.
    expect(screen.getByRole("button", { name: messages.shot(8) })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: messages.shot(1) })).toBeNull();
    expect(screen.getByRole("status", { name: messages.playhead })).toHaveTextContent("0:14.0");
  });

  it("swaps two parts' shots, keeping the shots changed, and undoes it in one step", async () => {
    // The member changed three of 副歌's six shots; 主歌 has five slots.
    const changed = [8, 10, 12];
    for (const slot of changed) {
      const beat = fake.candidates(workId, slot).items[0].beat;
      fake.edit(workId, fake.timeline(workId).revision, { kind: "replace", slot, beat });
    }
    const kept = anchorsOf(3);
    const before = fake.timeline(workId);
    const parts = await openFilm();
    const [, verse, chorus] = within(parts).getAllByRole("button");

    const { drop } = drag(chorus, verse);
    expect(verse).toHaveAttribute("data-over", "true");
    expect(chorus).toHaveAttribute("data-dragged", "true");
    drop();
    expect(await screen.findByText(messages.done.reorder_parts())).toBeInTheDocument();

    const after = fake.timeline(workId);
    // 副歌's shots are in 主歌's place, its three changed ones among them;
    // the shot left out was one not changed. The film is no longer or shorter.
    expect(anchorsOf(2)).toEqual(kept);
    expect(after.parts.map((p) => p.label)).toEqual(["前奏", "副歌", "主歌", "尾奏"]);
    expect(after.duration).toBe(before.duration);
    expect(screen.queryByText(/个改过的镜头没有放下/)).toBeNull();
    // The shot track shows the part dropped onto, the selection gone.
    await waitFor(() => expect(within(parts).getAllByRole("button")[1]).toHaveAttribute("aria-current", "true"));
    expect(screen.getByRole("button", { name: messages.shot(3) })).toBeInTheDocument();

    // One undo puts both parts back, the changed shots where they were.
    await userEvent.click(screen.getByRole("button", { name: messages.undo }));
    expect(await screen.findByText(messages.undone)).toBeInTheDocument();
    expect(fake.timeline(workId).parts.map((p) => p.label)).toEqual(["前奏", "主歌", "副歌", "尾奏"]);
    expect(anchorsOf(3)).toEqual(kept);
  });

  it("says how many changed shots a smaller part could not keep", async () => {
    // All six of 副歌's shots changed; 前奏 has two slots.
    for (const slot of [8, 9, 10, 11, 12, 13]) {
      const beat = fake.candidates(workId, slot).items[0].beat;
      fake.edit(workId, fake.timeline(workId).revision, { kind: "replace", slot, beat });
    }
    const parts = await openFilm();
    const [intro, , chorus] = within(parts).getAllByRole("button");
    drag(chorus, intro).drop();
    expect(await screen.findByText(messages.anchorsLeftOut(4))).toBeInTheDocument();
  });

  it("says how many slots got no new beat when a smaller part's shots fill a larger one", async () => {
    const parts = await openFilm();
    const [intro, , chorus] = within(parts).getAllByRole("button");
    // 前奏's two shots into 副歌's six slots: four filled from their videos.
    drag(intro, chorus).drop();
    expect(await screen.findByText(messages.unfilled(4))).toBeInTheDocument();
    expect(fake.timeline(workId).unfilledSlots).toHaveLength(4);
  });

  it("has the parts' names in the shot track's tool row for a narrow or low window, clicked, not dragged", async () => {
    await openFilm();
    const track = screen.getByRole("region", { name: messages.shotTrack });
    // jsdom takes the base rules only: the names are hidden, as 1024 wide and more.
    const chip = await within(track).findByRole("button", { name: "副歌", hidden: true });
    expect(getComputedStyle(chip.parentElement as HTMLElement).display).toBe("none");
    expect(chip).not.toHaveAttribute("draggable");
    fireEvent.click(chip);
    expect(chip).toHaveAttribute("aria-current", "true");
    expect(screen.getByRole("button", { name: messages.shot(8) })).toBeInTheDocument();
  });

  it("does nothing for a drop on the part dragged, or off the blocks", async () => {
    const parts = await openFilm();
    const [, verse] = within(parts).getAllByRole("button");
    const revision = fake.timeline(workId).revision;
    const { carried } = drag(verse, verse);
    expect(verse).toHaveAttribute("data-over", "false");
    fireEvent.drop(verse, { dataTransfer: carried });
    fireEvent.dragEnd(verse, { dataTransfer: carried });
    expect(verse).toHaveAttribute("data-dragged", "false");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(fake.timeline(workId).revision).toBe(revision);
  });

  it("lets the sample's parts be clicked, not dragged", async () => {
    render(<VideoCutPanel poll={30} />);
    await userEvent.click(await screen.findByRole("button", { name: "示例" }));
    const parts = await screen.findByRole("region", { name: messages.parts });
    const blocks = await within(parts).findAllByRole("button");
    expect(blocks[1]).toBeEnabled();
    expect(blocks[1]).toHaveAttribute("draggable", "false");
    expect(screen.queryByText(messages.dragPartsHint)).toBeNull();
  });
});

describe("anchorsLeftOut", () => {
  const timeline = () => fake.timeline(workId);
  it("counts only the anchors beyond the slots they are poured into, both ways", () => {
    const shots = timeline().shots.map((s) => ({ ...s, anchor: s.part === 3 || s.part === 1 }));
    // 副歌's six anchors into 前奏's two slots: four; 前奏's two into six: none.
    expect(anchorsLeftOut(timeline().parts, shots, 3, 1)).toBe(4);
    expect(anchorsLeftOut(timeline().parts, shots, 1, 3)).toBe(4);
    expect(anchorsLeftOut(timeline().parts, shots, 3, 2)).toBe(1);
    expect(anchorsLeftOut(timeline().parts, shots, 2, 4)).toBe(0);
  });
});
