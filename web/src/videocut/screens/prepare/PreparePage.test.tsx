import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { http, server } from "../../../test/server";
import type { Project } from "../../api/client";
import { localImport } from "../../app/localImport";
import { VenusFake } from "../../mocks/fake";
import { videocutHandlers } from "../../mocks/handlers";
import { VideoCutPanel } from "../../VideoCutPanel";

// The browser's reading stands in here: jsdom decodes no video. A file
// with "bad" in its name cannot be read while broken; a held one waits.
const reading = vi.hoisted(() => ({
  broken: new Set<string>(),
  held: new Set<string>(),
  waiting: [] as (() => void)[],
}));
vi.mock("../../lib/localRead", async (actual) => ({
  ...(await actual<typeof import("../../lib/localRead")>()),
  readMetadata: async (file: File) => {
    if (reading.held.has(file.name)) await new Promise<void>((go) => reading.waiting.push(go));
    if (reading.broken.has(file.name)) throw new Error("not a video");
    const portrait = file.name.startsWith("v");
    const day = file.name.includes("2") ? "03" : "02";
    return {
      duration: 8,
      width: portrait ? 1080 : 1920,
      height: portrait ? 1920 : 1080,
      takenAt: `2026-11-${day}T20:00:00+08:00`,
    };
  },
  readFirstFrame: async () => new Blob(["jpeg"], { type: "image/jpeg" }),
}));

// The picker opens with chooseFiles; here it hands over chosen.
const picked = vi.hoisted(() => ({ files: [] as File[] }));
vi.mock("../../../lib/pickedFiles", async (actual) => ({
  ...(await actual<typeof import("../../../lib/pickedFiles")>()),
  chooseFiles: (_options: unknown, onChosen: (files: File[]) => void) => onChosen(picked.files),
}));

const modified = Date.parse("2026-11-20T08:00:00Z");
const video = (name: string) => new File([new Uint8Array(10)], name, { lastModified: modified });

let fake: VenusFake;
beforeEach(() => {
  fake = new VenusFake({ advanceOnRead: false });
  server.use(...videocutHandlers(fake, http));
});

afterEach(() => {
  localImport.clear();
  reading.broken.clear();
  reading.held.clear();
  reading.waiting.length = 0;
});

// prepare makes a project of files through the start page's list, as 下一步
// does, and opens its prepare page.
async function prepare(names: string[]): Promise<Project> {
  await localImport.addToPanel(names.map(video));
  await waitFor(() =>
    expect(localImport.getSnapshot().entries.some((e) => e.state === "read" || e.state === "failed")).toBe(true),
  );
  const project = await localImport.create();
  render(<VideoCutPanel poll={30} />);
  await userEvent.click(await screen.findByRole("button", { name: project.name }));
  await screen.findByRole("region", { name: "按天概览" });
  return project;
}

const start = () => screen.getByRole("button", { name: "开始生成" });
const box = (name: string) => screen.getByRole("checkbox", { name: `勾选 ${name}` });
const star = (name: string) => screen.getByRole("button", { name: `星标 ${name}` });

describe("the prepare page's files", () => {
  it("keeps 开始生成 off until every file is read (导入没读完不能生成)", async () => {
    reading.held.add("b.mov");
    await prepare(["a.mov", "b.mov"]);
    expect(start()).toBeDisabled();
    expect(screen.getByText(/导入1\/2/)).toBeInTheDocument();
    for (const go of reading.waiting.splice(0)) go();
    expect(await screen.findByText("导入完成·2段")).toBeInTheDocument();
    await waitFor(() => expect(start()).toBeEnabled());
  });

  it("deselects files it could not read, and selects one again once a retry reads it (读取失败后重试)", async () => {
    reading.broken.add("bad-1.mov");
    reading.broken.add("bad-2.mov");
    await prepare(["a.mov", "bad-1.mov", "bad-2.mov"]);
    await screen.findByText("2段导入失败");
    expect(box("bad-1.mov")).not.toBeChecked();
    expect(box("bad-1.mov")).toBeDisabled();
    expect(star("bad-1.mov")).toBeDisabled();
    // The others go on: 开始生成 is open without them.
    expect(start()).toBeEnabled();
    reading.broken.delete("bad-1.mov");
    // 重试 on the line under the top bar reads every failed file again.
    await userEvent.click(
      within(screen.getByText("2段导入失败").parentElement as HTMLElement).getByRole("button", { name: "重试" }),
    );
    expect(await screen.findByText("「bad-2.mov」无法读取，已取消勾选")).toBeInTheDocument();
    await waitFor(() => expect(box("bad-1.mov")).toBeChecked());
    expect(box("bad-2.mov")).not.toBeChecked();
  });

  it("says to select one file when every selected one failed (勾选的段全部读取失败)", async () => {
    reading.broken.add("bad-1.mov");
    await prepare(["a.mov", "bad-1.mov"]);
    await screen.findByText("1段导入失败");
    await userEvent.click(box("a.mov"));
    expect(await screen.findByText("至少勾选1段")).toBeInTheDocument();
    expect(start()).toBeDisabled();
  });

  it("selects a file it stars, and refuses a sixth star (星标自动勾选与上限)", async () => {
    const names = ["a.mov", "b.mov", "c.mov", "d.mov", "e.mov", "f.mov", "g.mov"];
    await prepare(names);
    await waitFor(() => expect(box("g.mov")).toBeChecked());
    await userEvent.click(box("e.mov"));
    await waitFor(() => expect(box("e.mov")).not.toBeChecked());
    for (const name of ["a.mov", "b.mov", "c.mov", "d.mov"]) {
      await userEvent.click(star(name));
      await waitFor(() => expect(star(name)).toHaveAttribute("aria-pressed", "true"));
    }
    await userEvent.click(star("e.mov"));
    await waitFor(() => expect(star("e.mov")).toHaveAttribute("aria-pressed", "true"));
    expect(box("e.mov")).toBeChecked();
    await userEvent.click(star("f.mov"));
    expect(await screen.findByText("最多星标5段")).toBeInTheDocument();
    expect(star("f.mov")).toHaveAttribute("aria-pressed", "false");
  });

  it("unstars a starred file left out", async () => {
    await prepare(["a.mov", "b.mov"]);
    await waitFor(() => expect(box("a.mov")).toBeChecked());
    await userEvent.click(star("a.mov"));
    await waitFor(() => expect(star("a.mov")).toHaveAttribute("aria-pressed", "true"));
    await userEvent.click(box("a.mov"));
    await waitFor(() => expect(box("a.mov")).not.toBeChecked());
    expect(star("a.mov")).toHaveAttribute("aria-pressed", "false");
  });

  it("selects a whole day, and puts portrait files first on 竖拍", async () => {
    await prepare(["a.mov", "v-a.mov", "b2.mov"]);
    await waitFor(() => expect(box("b2.mov")).toBeChecked());
    const dayBox = screen.getByRole("checkbox", { name: /^勾选 11-02/ });
    await userEvent.click(dayBox);
    await waitFor(() => expect(box("a.mov")).not.toBeChecked());
    expect(box("v-a.mov")).not.toBeChecked();
    expect(box("b2.mov")).toBeChecked();
    expect(screen.getByText("已排除·2段")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "竖拍1" }));
    const day = dayBox.closest("div")?.parentElement as HTMLElement;
    const order = within(day)
      .getAllByRole("checkbox", { name: /^勾选 .*\.mov$/ })
      .map((input) => input.getAttribute("aria-label"));
    expect(order).toEqual(["勾选 v-a.mov", "勾选 a.mov"]);
  });

  it("marks files not found after a reload, and takes one out on 跳过", async () => {
    reading.held.add("new.mov");
    const project = await prepare(["a.mov"]);
    picked.files = [video("new.mov")];
    await userEvent.click(screen.getByRole("button", { name: "+ 添加素材" }));
    await waitFor(() => expect(fake.project(project.id).fileCount).toBe(2));
    // The reload: this tab's files are gone; a.mov is chosen again.
    localImport.clear();
    localImport.rechoose(fake.project(project.id), [video("a.mov")]);
    expect(await screen.findByText("1段没找到文件")).toBeInTheDocument();
    expect(start()).toBeDisabled();
    await userEvent.click(
      within(screen.getByText("1段没找到文件").parentElement as HTMLElement).getByRole("button", { name: "跳过" }),
    );
    await waitFor(() => expect(fake.project(project.id).fileCount).toBe(1));
    await waitFor(() => expect(start()).toBeEnabled());
  });

  it("adds files up to 200 (添加素材)", async () => {
    const names = Array.from({ length: 198 }, (_, i) => `${i}.mov`);
    await prepare(names);
    picked.files = [video("x.mov"), video("y.mov"), video("z.mov")];
    await userEvent.click(screen.getByRole("button", { name: "+ 添加素材" }));
    expect(await screen.findByText("一个作品最多200段，1段没有加入")).toBeInTheDocument();
    await waitFor(() => expect(box("y.mov")).toBeChecked());
    expect(screen.queryByRole("checkbox", { name: "勾选 z.mov" })).toBeNull();
  });
});
