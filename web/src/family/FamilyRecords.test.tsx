import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { emptySchedule, type FamilyOptions, familyGrowth, familyOverview, familyRecord } from "../test/handlers/family";
import { asset, photosHandlers, privateLibrary, sharedLibrary } from "../test/handlers/photos";
import { sizedScrollers } from "../test/layout";
import { apiError, http } from "../test/server";
import { fixToday } from "../test/today";
import type { FamilyRecordInput, FamilyScheduledDose } from "./api";
import {
  accepted,
  choose,
  compose,
  dialogOf,
  dropped,
  openBoard,
  openFamily,
  type Place,
  press,
  refuse,
  serve,
  serveUploads,
  setupFamily,
  shownBoard,
  sideOf,
  twoBabies,
  writes,
} from "./testFamily";

fixToday();
setupFamily();

const channel = "/api/v1/family/babies/baby_1";
const recordsPath = "/api/v1/family/babies/{babyId}/records";
const saving = http.post(recordsPath, ({ response }) => response(201).json(familyRecord({ id: "rec_new" })));
const requestKey = expect.stringMatching(/^[0-9a-f-]{36}$/);
const closed = () => waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
const setDate = (editor: Place, label: string, value: string) =>
  fireEvent.change(editor.getByLabelText(label), { target: { value } });
const dose = (overrides: Partial<FamilyScheduledDose>): FamilyScheduledDose => ({
  code: "dtap",
  name: "百白破疫苗",
  dose: 1,
  programme: true,
  ageLabel: "2月龄",
  dueDate: "2026-05-15",
  status: "available",
  ...overrides,
});
const video = (name: string) => new File(["clip"], name, { type: "video/mp4" });

describe("writing a record", () => {
  it.each<{ name: string; open(): Promise<Place>; fill(editor: Place): Promise<unknown>; saved: FamilyRecordInput }>([
    {
      name: "a journal entry",
      open: () => compose("日志"),
      fill: (editor) => userEvent.type(editor.getByLabelText("内容"), "外婆来看你了"),
      saved: { kind: "journal", text: "外婆来看你了", occurredOn: "2026-10-12", photos: [] },
    },
    {
      name: "the height typed right after the editor opens",
      open: () => compose("身高体重"),
      fill: () => userEvent.keyboard("71.5"),
      saved: { kind: "measurement", text: "", occurredOn: "2026-10-12", measurement: { heightCm: 71.5 } },
    },
    {
      name: "a dose that is due",
      open: async () => {
        await press(screen, "记录百白破疫苗第 2 剂");
        return dialogOf("记录疫苗接种");
      },
      fill: async (editor) => {
        await userEvent.type(editor.getByLabelText("接种单位（可选）"), "社区医院");
        await userEvent.type(editor.getByLabelText("批号（可选）"), "B7");
      },
      saved: {
        kind: "vaccine",
        text: "",
        occurredOn: "2026-10-12",
        vaccine: { code: "dtap", dose: 2, clinic: "社区医院", batch: "B7" },
        certificates: [],
      },
    },
    {
      name: "a vaccine the catalog does not list",
      open: () => compose("疫苗", "记录疫苗接种"),
      fill: async (editor) => {
        await userEvent.selectOptions(editor.getByLabelText("疫苗"), "其他疫苗…");
        await userEvent.type(editor.getByLabelText("疫苗名称"), "黄热疫苗");
        setDate(editor, "接种日期", "2026-10-01");
      },
      saved: {
        kind: "vaccine",
        text: "",
        occurredOn: "2026-10-01",
        vaccine: { code: "custom", name: "黄热疫苗", dose: 1, clinic: "", batch: "" },
        certificates: [],
      },
    },
    {
      name: "one of the common milestones",
      open: () => compose("大事记"),
      fill: async (editor) => {
        await press(editor, "第一次笑");
        await userEvent.type(editor.getByLabelText("说明（可选）"), "对着外婆");
        setDate(editor, "日期", "2026-05-20");
      },
      saved: {
        kind: "milestone",
        text: "对着外婆",
        occurredOn: "2026-05-20",
        milestone: { title: "第一次笑" },
        photos: [],
      },
    },
    {
      name: "words for a day every baby has",
      open: async () => {
        await openBoard("大事记");
        await press(screen, "配上照片和说明");
        return dialogOf("满月");
      },
      fill: (editor) => userEvent.type(editor.getByLabelText("说明（可选）"), "剃了头"),
      saved: { kind: "milestone", text: "剃了头", milestone: { title: "", autoKey: "month-1" }, photos: [] },
    },
  ])("saves $name and shows it", async ({ open, fill, saved }) => {
    const age = { years: 0, months: 1, days: 0, totalMonths: 1 };
    const record = familyRecord({
      id: "rec_new",
      ...(saved.kind === "journal" && { text: saved.text, occurredOn: saved.occurredOn, authorId: "user:mom" }),
    });
    const family: FamilyOptions = {
      schedule: { ...emptySchedule, doses: [dose({ dose: 2, dueDate: "2026-10-02" })] },
    };
    serve(
      family,
      http.get("/api/v1/family/babies/{babyId}/milestones", ({ response }) =>
        response(200).json({ items: [{ date: "2026-04-15", age, auto: "month-1", title: "满月", upcoming: false }] }),
      ),
      http.post(recordsPath, ({ response }) => {
        family.records = [record];
        return response(201).json(record);
      }),
    );
    openFamily();
    const editor = await open();
    await fill(editor);
    await press(editor, "保存");
    await closed();
    expect(await screen.findByText(record.text)).toBeInTheDocument();
    expect(writes).toEqual([[`POST ${channel}/records`, { requestKey, ...saved }]]);
  });

  it("asks before saving a measurement far from the one before", async () => {
    const last = { recordId: "rec_1", date: "2026-09-15", ageMonths: 6, heightCm: 70, weightKg: 8 };
    serve({ growth: { ...familyGrowth, measurements: [last] } }, saving);
    openFamily();
    const measure = async (height: string, weight: string) => {
      const editor = await compose("身高体重");
      await userEvent.type(editor.getByLabelText("身长 / 身高（cm）"), height);
      await userEvent.type(editor.getByLabelText("体重（kg）"), weight);
      await press(editor, "保存");
      return editor;
    };
    await measure("71", "8.4");
    await closed();
    expect(writes).toHaveLength(1);
    const editor = await measure("61", "12");
    const warning = "体重比上次（8.00 kg）变化超过 30%，身长比上次（70.0 cm）少了 2 cm 以上，请核对后再保存。";
    expect(editor.getByText(warning)).toBeVisible();
    expect(writes).toHaveLength(1);
    await press(editor, "仍然保存");
    await closed();
    expect(writes).toHaveLength(2);
  });

  it("changes a record over the version read, without its unchanged photos, and says what is refused", async () => {
    const mine = familyRecord({
      authorId: "user:mom",
      photos: [{ assetId: "photo:1", video: false, role: "album" }],
      version: 3,
    });
    let tries = 0;
    serve(
      { records: [mine] },
      http.patch("/api/v1/family/records/{recordId}", ({ response }) =>
        ++tries === 1 ? response.untyped(refuse(409, "changed")) : response(200).json(mine),
      ),
    );
    openFamily();
    await choose(screen, "更多操作", "编辑");
    const editor = await dialogOf("编辑日志");
    await userEvent.type(editor.getByLabelText("内容"), "！");
    await press(editor, "保存");
    expect(await editor.findByText("已经有人先保存了修改，请关闭后重新打开再改")).toBeVisible();
    expect(editor.getByLabelText("内容")).toHaveValue("今天第一次笑出了声！");
    await press(editor, "保存");
    await closed();
    const changed = { text: "今天第一次笑出了声！", occurredOn: "2026-10-28", version: 3 };
    expect(writes).toEqual(Array(2).fill(["PATCH /api/v1/family/records/rec_1", changed]));
  });

  it.each<{ name: string; open(): Promise<Place>; write(editor: Place): Promise<unknown> }>([
    {
      name: "the text of a journal",
      open: () => compose("日志"),
      write: (editor) => userEvent.type(editor.getByLabelText("内容"), "写了一大段"),
    },
    {
      name: "the files chosen",
      open: () => compose("照片视频"),
      write: async (editor) =>
        fireEvent.drop(editor.getByRole("button", { name: "选择或拖入文件" }), dropped(video("滑梯.mp4"))),
    },
    {
      name: "a new baby",
      open: async () => {
        await press(screen, "添加宝宝");
        return dialogOf("添加宝宝");
      },
      write: (editor) => userEvent.type(editor.getByLabelText("姓名"), "李豆豆"),
    },
  ])("asks before $name is given up, and not before that", async ({ open, write }) => {
    serve();
    openFamily();
    await press(await open(), "取消");
    await closed();
    const editor = await open();
    await write(editor);
    await press(editor, "取消");
    expect(await screen.findByRole("alertdialog", { name: "放弃未保存的内容？" })).toBeVisible();
  });

  it("goes on in the editor from the line at the top, which is cleared once that is saved", async () => {
    const entry = familyRecord({
      id: "rec_new",
      authorId: "user:mom",
      text: "带了照片的日志",
      occurredOn: "2026-10-12",
    });
    serve(
      {},
      http.post(recordsPath, ({ response }) => response(201).json(entry)),
    );
    openFamily();
    const line = await screen.findByRole("textbox", { name: "写日志" });
    await userEvent.type(line, "带了照片的日志");
    // Giving up on the photos leaves what was written.
    await press(screen, "加照片");
    await press(await dialogOf("记录日志"), "取消");
    await closed();
    expect(line).toHaveValue("带了照片的日志");
    await press(screen, "加照片");
    await press(await dialogOf("记录日志"), "保存");
    await waitFor(() => expect(line).toHaveValue(""));
    expect(writes).toEqual([
      [
        `POST ${channel}/records`,
        { requestKey, kind: "journal", text: "带了照片的日志", occurredOn: "2026-10-12", photos: [] },
      ],
    ]);
  });
});

// A real dialog and a disposable record, with the store's same-key / current-row
// and fixed-version edit semantics. No live family or NAS is involved.
describe("saving a pure-text journal", () => {
  const id = "rec_first";
  const first = { text: "第一次走路", occurredOn: "2026-10-12" };
  const next = { text: "第一次走路，走了五步", occurredOn: "2026-10-10" };
  const lost = () => refuse(502, "request_failed");
  const putWords = (editor: Place, words: typeof first) => {
    fireEvent.change(editor.getByLabelText("内容"), { target: { value: words.text } });
    setDate(editor, "日期", words.occurredOn);
  };

  it.each(["answered", "unanswered", "already edited"] as const)(
    "keeps the changed journal when its create key returns the first saved entry: %s",
    async (result) => {
      const family: FamilyOptions = { records: [] };
      serve(
        family,
        http.post(recordsPath, async ({ request, response }) => {
          const input = await request.json();
          if (!family.records?.length) {
            family.records = [
              familyRecord({ id, authorId: "user:mom", text: input.text, occurredOn: input.occurredOn }),
            ];
            return response.untyped(lost()); // committed, reply lost
          }
          if (result === "already edited") family.records[0].version = 2;
          return response(201).json(family.records[0]);
        }),
        http.patch("/api/v1/family/records/{recordId}", async ({ request, response }) => {
          const input = await request.json();
          const row = family.records![0];
          if (input.version !== row.version) return response.untyped(refuse(409, "changed"));
          Object.assign(row, { text: input.text, occurredOn: input.occurredOn, version: row.version + 1 });
          return result === "unanswered" ? response.untyped(lost()) : response(200).json(row);
        }),
        http.get("/api/v1/family/records/{recordId}", ({ response }) => response(200).json(family.records![0])),
      );
      openFamily();
      const editor = await compose("日志");
      putWords(editor, first);
      await press(editor, "保存");
      await waitFor(() => expect(editor.getByRole("button", { name: "保存" })).toBeEnabled());
      putWords(editor, next);
      await press(editor, "保存");
      await waitFor(() => expect(writes).toHaveLength(2));
      await waitFor(() => expect(screen.queryByRole("button", { name: "正在保存…" })).toBeNull());
      const key = (writes[0][1] as FamilyRecordInput).requestKey;
      expect(key).toEqual(requestKey);
      expect(writes.map(([, input]) => (input as FamilyRecordInput).requestKey)).toEqual([key, key]);
      expect(family.records).toEqual([expect.objectContaining(first)]);
      expect(
        screen.queryByRole("dialog"),
        "The NAS still has only the first words; do not discard the revision",
      ).not.toBeNull();
      expect(editor.getByLabelText("内容")).toHaveValue(next.text);
      expect(editor.getByLabelText("日期")).toHaveValue(next.occurredOn);
      expect(editor.getByText(first.text)).toBeVisible();
      if (result === "already edited") {
        expect(editor.queryByRole("button", { name: "确认更新这条日记" })).toBeNull();
        return;
      }
      await press(editor, "确认更新这条日记");
      const patch = [`PATCH /api/v1/family/records/${id}`, { ...next, version: 1 }];
      if (result === "unanswered") {
        expect(await editor.findByText("没有收到 NAS 的答复，请核对原日记")).toBeVisible();
        expect(within(editor.getByRole("region", { name: "原日记" })).getByText(next.text)).toBeVisible();
        expect(editor.getByLabelText("内容")).toHaveValue(next.text);
        expect(writes.slice(2)).toEqual([patch]); // reads can't close the draft, even when it matches
        await press(editor, "确认更新这条日记");
        expect(await editor.findByText("已经有人先保存了修改，请关闭后重新打开再改")).toBeVisible();
        expect(writes.slice(2)).toEqual([patch, patch]); // never upgrade to the version just read
      } else {
        await closed();
        expect(writes.slice(2)).toEqual([patch]);
      }
      expect(family.records).toEqual([expect.objectContaining({ id, version: 2, ...next })]);
    },
  );

  it.each([
    { name: "the original text was committed", committed: true, retry: first },
    { name: "only the revised text is committed", committed: false, retry: next },
  ])("finishes normally with one record when the retry matches: $name", async ({ committed, retry }) => {
    let posts = 0;
    const family: FamilyOptions = { records: [] };
    serve(
      family,
      http.post(recordsPath, async ({ request, response }) => {
        const input = await request.json();
        posts++;
        if (!family.records?.length && (posts > 1 || committed))
          family.records = [familyRecord({ id, authorId: "user:mom", text: input.text, occurredOn: input.occurredOn })];
        return posts === 1 ? response.untyped(lost()) : response(201).json(family.records![0]);
      }),
    );
    openFamily();
    const editor = await compose("日志");
    putWords(editor, first);
    await press(editor, "保存");
    expect(await editor.findByText("没有收到 NAS 的答复，请核对列表")).toBeVisible();
    putWords(editor, retry);
    await press(editor, "保存");
    await closed();
    expect(family.records).toEqual([expect.objectContaining({ id, version: 1, ...retry })]);
    const keys = writes.map(([, input]) => (input as FamilyRecordInput).requestKey);
    expect(keys).toEqual([requestKey, keys[0]]);
    expect(posts).toBe(2);
  });

  it("keeps the draft when the journal page cannot be displayed, and reads it again without saving", async () => {
    let reads = 0;
    const recent = familyRecord({ ...first });
    serve(
      {},
      http.post(recordsPath, ({ response }) => response.untyped(HttpResponse.error())),
      http.get(recordsPath, ({ request, response }) => {
        if (new URL(request.url).searchParams.get("kind") !== "journal") return response(200).json({ records: [] });
        if (++reads === 1) return response.untyped(HttpResponse.json({ records: [{ ...recent, occurredOn: null }] }));
        return response(200).json({ records: [recent] });
      }),
    );
    openFamily();
    const editor = await compose("日志");
    putWords(editor, next);
    await press(editor, "保存");
    expect(await editor.findByRole("button", { name: "重新读取" })).toBeEnabled();
    expect(editor.getByLabelText("内容")).toHaveValue(next.text);
    expect(editor.getByLabelText("日期")).toHaveValue(next.occurredOn);
    await press(editor, "重新读取");
    expect(await editor.findByRole("region", { name: "最近日志" })).toHaveTextContent(first.text);
    expect(editor.getByLabelText("内容")).toHaveValue(next.text);
    expect(editor.getByLabelText("日期")).toHaveValue(next.occurredOn);
    expect(reads).toBe(2);
    expect(writes).toHaveLength(1);
  });

  it("rereads the recent journal page in the open editor, not the inactive board or the write", async () => {
    let pageReads = 0;
    const older = { text: "补记春天的散步", occurredOn: "2026-04-01" };
    const recent = familyRecord({ text: "昨天的散步", occurredOn: "2026-10-11" });
    serve(
      {},
      http.post(recordsPath, ({ response }) => response.untyped(lost())),
      http.get(recordsPath, ({ request, response }) => {
        if (new URL(request.url).searchParams.get("kind") !== "journal") return response(200).json({ records: [] });
        return ++pageReads === 1 ? response.untyped(lost()) : response(200).json({ records: [recent], next: "older" });
      }),
    );
    const { ask } = openFamily();
    const editor = await compose("日志");
    putWords(editor, older);
    ask({ board: "growth" });
    await waitFor(() => expect(shownBoard()).toBe("成长"));
    await press(editor, "保存");
    expect(await editor.findByText("没有收到 NAS 的答复，列表也没有更新")).toBeVisible();
    expect(pageReads).toBe(1);
    expect(writes).toHaveLength(1);
    await press(editor, "重新读取");
    expect(await editor.findByText("没有收到 NAS 的答复，请核对列表")).toBeVisible();
    expect(within(editor.getByRole("region", { name: "最近日志" })).getByText(recent.text)).toBeVisible();
    expect(editor.queryByRole("button", { name: "重新读取" })).toBeNull();
    expect(editor.getByLabelText("内容")).toHaveValue(older.text);
    expect(editor.getByLabelText("日期")).toHaveValue(older.occurredOn);
    expect(editor.getByRole("button", { name: "保存" })).toBeEnabled();
    expect(pageReads).toBe(2);
    expect(writes).toHaveLength(1); // absence from this page neither confirms nor repeats a write
    await press(editor, "取消");
    expect(await screen.findByRole("alertdialog", { name: "放弃未保存的内容？" })).toBeVisible();
  });
});

describe("photos and recordings", () => {
  const libraries = http.get("/api/v1/photos/libraries", ({ response }) =>
    response(200).json({ items: [privateLibrary, sharedLibrary] }),
  );

  it("puts dropped files into the shared library, only the failed ones again, and then records them", async () => {
    let full = true;
    serveUploads((form) => {
      const { name } = form.get("file") as File;
      if (name === "a.mp4" || !full) return [201, asset(`photo:${name}`)];
      full = false;
      return [507, apiError("insufficient_storage")];
    });
    serve({ overview: twoBabies() }, libraries, saving);
    openFamily();
    const window = (await sideOf("小米粒")).parentElement!;
    fireEvent.dragEnter(window, dropped(video("a.mp4")));
    expect(await screen.findByText("松开以添加到米米的时间线")).toBeInTheDocument();
    fireEvent.drop(window, dropped(video("a.mp4"), video("b.mp4")));
    const editor = await dialogOf("记录照片视频");
    await userEvent.click(editor.getByRole("checkbox", { name: "也放进二宝的频道" }));
    await press(editor, "保存");
    expect(await editor.findByText("有文件没有上传成功，可以再试一次，或移除它们后保存。")).toBeVisible();
    expect(editor.getAllByText("上传失败")).toHaveLength(1);
    await press(editor, "保存");
    await closed();
    const upload = "POST /api/v1/photos/libraries/library:shared/uploads";
    expect(writes).toEqual([
      [upload, { file: "a.mp4" }],
      [upload, { file: "b.mp4" }],
      [upload, { file: "b.mp4" }],
      [
        `POST ${channel}/records`,
        { requestKey, kind: "photos", text: "", photos: ["photo:a.mp4", "photo:b.mp4"], alsoBabies: ["baby_2"] },
      ],
    ]);
  });

  it("takes pasted files, leaves out those a record has no room for, and says so", async () => {
    serve();
    openFamily();
    const files = Array.from({ length: 201 }, (_, i) => video(`clip${i}.mp4`));
    // A paste goes to the window last pressed in.
    fireEvent.pointerDown(await sideOf("小米粒"));
    fireEvent.paste(document.body, { clipboardData: { files } });
    const editor = await dialogOf("记录照片视频");
    expect(editor.getAllByText(/^clip/)).toHaveLength(200);
    expect(editor.getByText("最多放 200 张，超出的 1 张没有加入")).toBeVisible();
    // A file taken off makes room for one.
    await press(editor, "移除 clip0.mp4");
    fireEvent.drop(editor.getByRole("button", { name: "添加文件" }), dropped(...files.slice(0, 3)));
    expect(editor.getAllByText(/^clip/)).toHaveLength(200);
    expect(editor.getByText("最多放 200 张，超出的 2 张没有加入")).toBeVisible();
  });

  it("keeps every file chosen after the first, though the picker empties its list", async () => {
    serve();
    openFamily();
    const editor = await compose("照片视频");
    const picker = screen.getByRole("dialog").querySelector<HTMLInputElement>("input[type=file]")!;
    // Browsers clear the same FileList when the input's value is emptied;
    // jsdom and user-event leave the one they handed out as it was.
    for (const name of ["滑梯.mp4", "秋千.mp4"]) {
      const list = [video(name)];
      Object.defineProperty(picker, "files", { configurable: true, value: list });
      const empty = () => void list.splice(0);
      Object.defineProperty(picker, "value", { configurable: true, get: () => "", set: empty });
      fireEvent.change(picker);
    }
    expect(await editor.findByText("滑梯.mp4")).toBeVisible();
    expect(editor.getByText("秋千.mp4")).toBeVisible();
  });

  it("takes a recording made elsewhere where the page may not use the microphone", async () => {
    serveUploads(() => [201, familyRecord({ kind: "recording" })]);
    serve();
    openFamily();
    const editor = await compose("录音");
    expect(editor.getByText(/^通过局域网用 HTTP 打开时，浏览器不允许网页使用麦克风。/)).toBeVisible();
    expect(editor.queryByRole("button", { name: "开始录音" })).toBeNull();
    const picker = screen.getByRole("dialog").querySelector<HTMLInputElement>("input[type=file]")!;
    await userEvent.upload(picker, new File(["x"], "咿呀.m4a", { type: "audio/mp4" }));
    await userEvent.type(editor.getByLabelText("标题"), "第一声爸爸");
    await press(editor, "保存");
    await closed();
    expect(writes).toEqual([
      [`POST ${channel}/recordings`, { requestKey, title: "第一声爸爸", occurredOn: "2026-10-12", file: "咿呀.m4a" }],
    ]);
  });

  it("lets go of the microphone after a recording, and when it is granted after the editor closed", async () => {
    const released = vi.fn();
    const grants: Array<() => void> = [];
    const getUserMedia = () =>
      new Promise((grant) => grants.push(() => grant({ getTracks: () => [{ stop: released }] })));
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia } });
    onTestFinished(() => void Reflect.deleteProperty(navigator, "mediaDevices"));
    vi.stubGlobal("isSecureContext", true);
    vi.stubGlobal(
      "MediaRecorder",
      class {
        mimeType = "audio/webm;codecs=opus";
        ondataavailable?: (event: { data: Blob }) => void;
        onstop?: () => void;
        start() {}
        stop() {
          this.ondataavailable?.({ data: new Blob(["x"]) });
          this.onstop?.();
        }
      },
    );
    serveUploads(() => [201, familyRecord({ kind: "recording" })]);
    serve();
    openFamily();
    let editor = await compose("录音");
    // Pressed again while the browser asks, it asks for no second microphone.
    await userEvent.dblClick(editor.getByRole("button", { name: "开始录音" }));
    expect(grants).toHaveLength(1);
    await press(editor, "取消");
    await closed();
    grants[0]();
    await waitFor(() => expect(released).toHaveBeenCalledTimes(1));

    editor = await compose("录音");
    await press(editor, "开始录音");
    grants[1]();
    await userEvent.click(await editor.findByRole("button", { name: /^停止录音/ }));
    await waitFor(() => expect(released).toHaveBeenCalledTimes(2));
    await press(editor, "保存");
    await closed();
    expect(writes).toEqual([
      [`POST ${channel}/recordings`, { requestKey, title: "", occurredOn: "2026-10-12", file: "录音.webm" }],
    ]);
  });

  describe("chosen from the photo library", () => {
    // The photo grid lays out only in an element of some size.
    sizedScrollers({ height: 600, width: 900 });

    it("join from both libraries, without what the channel has, the member's own as copies", async () => {
      const shared = (id: string) => asset(id, { libraryId: sharedLibrary.id });
      serve(
        {},
        ...photosHandlers({
          family: familyOverview,
          libraries: () => [sharedLibrary, { ...privateLibrary, ownerUserId: "user:mom" }],
          timelines: {
            [sharedLibrary.id]: () => [shared("photo:s1"), shared("photo:s2")],
            [privateLibrary.id]: () => [asset("photo:p1"), asset("photo:p2", { sharedCopy: "photo:s3" })],
          },
        }),
        http.post("/api/v1/family/babies/{babyId}/album/contains", ({ response }) =>
          response(200).json({ assetIds: ["photo:s1"] }),
        ),
        http.post("/api/v1/photos/assets/{assetId}/copies", ({ response }) => response(201).json(shared("photo:c1"))),
        saving,
      );
      openFamily();
      const editor = await compose("照片视频");
      await press(editor, "从相册选择");
      const picker = await dialogOf("从相册选择");
      const tick = async (name: string) =>
        userEvent.click(await picker.findByRole("checkbox", { name: `选择 ${name}.jpg` }));

      // A photo the channel has says so and stays unchosen.
      expect(await picker.findByText("已在频道中")).toBeInTheDocument();
      await tick("photo:s1");
      expect(picker.getByRole("button", { name: "添加" })).toBeDisabled();
      await tick("photo:s2");
      await userEvent.click(picker.getByRole("tab", { name: "我的图库" }));
      await tick("photo:p1");
      await tick("photo:p2");
      expect(picker.getByText("已选 3 张，其中 1 张会复制到共享图库，家人都能看到")).toBeVisible();
      await press(picker, "添加 3 张");
      expect(await editor.findByRole("button", { name: "移除 photo:p2.jpg" })).toBeVisible();
      await press(editor, "保存");
      await closed();
      // Only the photo without a shared copy is copied, into the shared library.
      expect(writes.filter(([write]) => !write.endsWith("/album/contains"))).toEqual([
        ["POST /api/v1/photos/assets/photo:p1/copies", { libraryId: sharedLibrary.id }],
        [
          `POST ${channel}/records`,
          { requestKey, kind: "photos", text: "", photos: ["photo:s2", "photo:c1", "photo:s3"] },
        ],
      ]);
    });
  });
});

describe("a record in the timeline", () => {
  it("takes a comment once though its answer was lost, and lets go of it", async () => {
    let tries = 0;
    serve(
      { records: [familyRecord()] },
      http.post("/api/v1/family/records/{recordId}/comments", ({ response }) =>
        ++tries === 1
          ? HttpResponse.error()
          : response(201).json({
              id: "c_1",
              recordId: "rec_1",
              text: "妈，辛苦了",
              authorId: "user:mom",
              authorName: "mom",
              createdAt: "2026-10-12T03:00:00Z",
            }),
      ),
      accepted,
    );
    openFamily();
    await press(screen, "留言");
    const field = screen.getByRole("textbox", { name: "留言" });
    await userEvent.type(field, "妈，辛苦了{Enter}");
    await waitFor(() => expect(writes).toHaveLength(1));
    await press(screen, "发送");
    expect(await screen.findByText("妈，辛苦了")).toBeInTheDocument();
    expect(field).toHaveValue("");
    const { requestKey: sent } = writes[0][1] as { requestKey: string };
    const comment = ["POST /api/v1/family/records/rec_1/comments", { text: "妈，辛苦了", requestKey: sent }];
    expect(sent).toEqual(requestKey);
    expect(writes).toEqual([comment, comment]);

    await choose(screen, "留言操作", "删除留言");
    await waitFor(() => expect(screen.queryByText("妈，辛苦了")).toBeNull());
    expect(writes[2]).toEqual(["DELETE /api/v1/family/comments/c_1"]);
  });

  it("takes a reaction with one tap, and keeps it when taking it back fails", async () => {
    const both = [{ name: "heart" as const, accountIds: ["user:grandma", "user:mom"] }];
    let tries = 0;
    serve(
      { records: [familyRecord()] },
      http.put("/api/v1/family/records/{recordId}/reactions/{reaction}", ({ response }) =>
        response(200).json({ items: both }),
      ),
      http.delete("/api/v1/family/records/{recordId}/reactions/{reaction}", ({ response }) =>
        ++tries === 1
          ? response.untyped(refuse(404, "not_found"))
          : response(200).json({ items: [{ name: "heart", accountIds: ["user:grandma"] }] }),
      ),
    );
    openFamily();
    await press(screen, "表情回应");
    await press(screen, "回应 ❤️");
    const mine = { name: "❤️ 2：外婆、妈妈", pressed: true };
    await userEvent.click(await screen.findByRole("button", mine));
    expect(await screen.findByText("内容已不存在")).toBeVisible();
    await userEvent.click(await screen.findByRole("button", mine));
    expect(await screen.findByRole("button", { name: "❤️ 1：外婆", pressed: false })).toBeInTheDocument();
    const path = "/api/v1/family/records/rec_1/reactions/heart";
    expect(writes).toEqual([[`PUT ${path}`], [`DELETE ${path}`], [`DELETE ${path}`]]);
  });

  it("plays a recording", async () => {
    const played = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
    serve({ records: [familyRecord({ kind: "recording", text: "第一声爸爸" })] });
    openFamily();
    const entry = (await screen.findByText("第一声爸爸")).closest("article")!;
    await press(within(entry), "播放录音");
    expect(played.mock.contexts).toEqual([entry.querySelector("audio")]);
    expect(entry.querySelector("audio")).toHaveAttribute("src", "/api/v1/family/records/rec_1/audio");
  });

  it("opens its photos in the window's viewer", async () => {
    const onShowPhoto = vi.fn();
    const photos = ["photo:1", "photo:2"].map((assetId) => ({ assetId, video: false, role: "album" as const }));
    serve(
      { records: [familyRecord({ kind: "photos", photos })] },
      http.get("/api/v1/photos/assets/{assetId}", ({ params, response }) => response(200).json(asset(params.assetId))),
    );
    openFamily({ onShowPhoto });
    await press(screen, "查看第 1 张照片");
    const viewer = await dialogOf("1 / 2");
    await userEvent.keyboard("{ArrowRight}");
    expect(await viewer.findByRole("heading", { name: "2 / 2" })).toBeVisible();
    await press(viewer, "在相册中打开");
    expect(onShowPhoto.mock.calls).toEqual([["photo:2"]]);
    await press(viewer, "上一张");
    expect(await viewer.findByRole("heading", { name: "1 / 2" })).toBeVisible();
    await press(viewer, "关闭");
    await closed();
  });

  it("is deleted, and comes back with 撤销 or from 最近删除", async () => {
    const gone = familyRecord();
    const family = { records: [gone, familyRecord({ id: "rec_2", text: "另一篇" })] };
    const all = family.records;
    serve(
      family,
      http.delete("/api/v1/family/records/{recordId}", ({ response }) => {
        family.records = all.slice(1);
        return response(204).empty();
      }),
      http.post("/api/v1/family/records/{recordId}/restore", ({ response }) => {
        family.records = all;
        return response(200).json(gone);
      }),
      http.get("/api/v1/family/babies/{babyId}/trash", ({ response }) => response(200).json({ items: [gone] })),
    );
    openFamily();
    const remove = async () => {
      await choose(within((await screen.findByText(gone.text)).closest("article")!), "更多操作", "删除");
      await waitFor(() => expect(screen.queryByText(gone.text)).toBeNull());
    };
    await remove();
    expect(await screen.findByText("已删除这条日志")).toBeVisible();
    await press(screen, "撤销");
    await remove();
    await press(screen, "最近删除");
    const trash = await dialogOf("最近删除");
    expect(await trash.findByText(`日志：${gone.text}`)).toBeVisible();
    await press(trash, "恢复");
    expect(await trash.findByText("没有最近删除的记录。")).toBeVisible();
    await press(trash, "关闭");
    expect(await screen.findByText(gone.text)).toBeInTheDocument();
    const path = "/api/v1/family/records/rec_1";
    const twice = [[`DELETE ${path}`], [`POST ${path}/restore`]];
    expect(writes).toEqual([...twice, ...twice]);
  });
});

describe("the other boards", () => {
  it("show the growth of each measure, and correct or delete a measurement", async () => {
    const latest = (value: number) => ({ value, date: "2026-10-01", ageMonths: 6.5, lower: "P25", upper: "P50" });
    const measurement = { heightCm: 66, weightKg: 7.2 };
    const measured = familyRecord({ kind: "measurement", text: "", occurredOn: "2026-10-01", measurement });
    serve(
      {
        growth: {
          ...familyGrowth,
          measurements: [{ recordId: "rec_1", date: "2026-10-01", ageMonths: 6.5, ...measurement }],
          latest: { height: latest(66), weight: latest(7.2) },
        },
      },
      http.get("/api/v1/family/records/{recordId}", ({ response }) => response(200).json(measured)),
      http.patch("/api/v1/family/records/{recordId}", ({ response }) => response(200).json(measured)),
      accepted,
    );
    openFamily();
    await openBoard("成长");
    expect(await screen.findByRole("img", { name: "身长曲线，单位 cm" })).toBeInTheDocument();
    const weight = screen.getByRole("button", { name: /^体重/ });
    expect(weight).toHaveTextContent("体重7.20kgP25—P50");
    await userEvent.click(weight);
    expect(screen.getByRole("img", { name: "体重曲线，单位 kg" })).toBeInTheDocument();
    expect(screen.getByRole("row", { name: /^10月1日 6\.5 月 66\.0 cm 7\.20 kg —/ })).toBeInTheDocument();

    await choose(screen, "10月1日的测量", "修改");
    const editor = await dialogOf("编辑身高体重");
    await userEvent.type(editor.getByLabelText("头围（cm）"), "43");
    await press(editor, "保存");
    await closed();
    for (const answer of ["取消", "删除"]) {
      await choose(screen, "10月1日的测量", "删除");
      await press(await dialogOf("删除这次测量？"), answer);
    }
    const path = "/api/v1/family/records/rec_1";
    const saved = { text: "", occurredOn: "2026-10-01", measurement: { ...measurement, headCm: 43 }, version: 1 };
    await waitFor(() => expect(writes).toEqual([[`PATCH ${path}`, saved], [`DELETE ${path}`]]));
  });

  it("fold the vaccine ages already done, and take the plan of paid ones", async () => {
    const given = { status: "given", givenOn: "2026-05-15" } as const;
    const schedule = {
      ...emptySchedule,
      doses: [
        dose({ code: "hepb", name: "乙肝疫苗", ageLabel: "出生时", dueDate: "2026-03-15", ...given }),
        dose({ code: "bcg", name: "卡介苗", ageLabel: "出生时", dueDate: "2026-03-15", ...given }),
        dose({ status: "replaced", replacedBy: "五联疫苗" }),
        dose({ code: "mmr", name: "麻腮风疫苗", ageLabel: "8月龄", dueDate: "2026-11-15", status: "upcoming" }),
      ],
    };
    const paid = dose({ code: "dtap-ipv-hib", name: "五联疫苗", programme: false, dueDate: "2026-10-15" });
    serve(
      { schedule },
      http.put("/api/v1/family/babies/{babyId}/vaccine-plan", ({ response }) =>
        response(200).json({ ...schedule, doses: [...schedule.doses, paid] }),
      ),
    );
    openFamily();
    await openBoard("疫苗");
    const fold = await screen.findByRole("button", { name: "出生时 — 2月龄的 3 剂都已完成" });
    expect(screen.getByText("麻腮风疫苗")).toBeVisible();
    expect(screen.queryByText("卡介苗")).toBeNull();
    await userEvent.click(fold);
    expect(screen.getByText("卡介苗")).toBeVisible();
    expect(screen.getAllByText("已种")).toHaveLength(2);
    expect(screen.getByText("已由五联疫苗完成")).toBeVisible();

    await press(screen, "自费疫苗");
    const plan = await dialogOf("自费疫苗计划");
    await userEvent.click(plan.getByRole("checkbox", { name: "五联疫苗（百白破-脊灰-Hib）" }));
    await press(plan, "保存");
    await closed();
    expect(await screen.findByText("第 1 剂 · 自费")).toBeVisible();
    expect(writes).toEqual([[`PUT ${channel}/vaccine-plan`, { codes: ["dtap-ipv-hib"] }]]);
  });
});
