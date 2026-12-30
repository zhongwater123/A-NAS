import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import type { FamilyOverview } from "../api.generated";
import { emptySchedule, familyBaby, familyOverview, familyRecord } from "../test/handlers/family";
import { http, server } from "../test/server";
import { fixToday } from "../test/today";
import {
  accepted,
  choose,
  compose,
  dialogOf,
  failing,
  openBoard,
  openFamily,
  press,
  refuse,
  second,
  serve,
  setupFamily,
  shownBoard,
  sideOf,
  twoBabies,
  unavailable,
  writes,
} from "./testFamily";

fixToday();
setupFamily();

const outside = familyOverview({ me: { status: "none", guardian: false }, members: [], babies: [] });
const journal = () => screen.findByRole("textbox", { name: "写日志" });
const ctrlEnter = "{Control>}{Enter}{/Control}";

it.each(["/api/v1/family", "/api/v1/family/catalog"])(
  "opens the channel another window asked for once %s can be read",
  async (path) => {
    serve({ overview: twoBabies() }, failing(path));
    const onIntentHandled = vi.fn();
    const intent = { babyId: second.id };
    openFamily({ intent, onIntentHandled });
    expect(await screen.findByText(unavailable)).toBeVisible();
    expect(onIntentHandled).not.toHaveBeenCalled();
    await press(screen, "重试");
    expect(await sideOf("二宝")).toBeVisible();
    expect(screen.getByRole("button", { name: "二宝" })).toHaveAttribute("aria-current", "page");
    await waitFor(() => expect(onIntentHandled.mock.calls).toEqual([[intent]]));
  },
);

describe("joining", () => {
  it("asks with a role of one's own, and opens once a guardian approves", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const family = { overview: outside };
    const me = { status: "pending", role: "舅舅", guardian: false } as const;
    serve(
      family,
      http.post("/api/v1/family/join", ({ response }) => {
        family.overview = { ...outside, me };
        return response(200).json(me);
      }),
    );
    openFamily();
    expect(await screen.findByRole("heading", { name: "加入家庭中心" })).toBeVisible();
    expect(screen.getByRole("button", { name: "申请加入" })).toBeDisabled();
    await userEvent.click(screen.getByRole("radio", { name: "其他" }));
    await userEvent.type(screen.getByRole("textbox", { name: "自己填写称呼" }), "舅舅");
    await press(screen, "申请加入");
    expect(await screen.findByText("等待家长批准")).toBeVisible();
    expect(screen.getByText("你申请以“舅舅”的身份加入家庭中心。")).toBeVisible();
    expect(writes).toEqual([["POST /api/v1/family/join", { role: "舅舅" }]]);

    family.overview = familyOverview();
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(await sideOf("小米粒")).toBeVisible();
  });

  it("asks once though the family cannot be read afterwards, and takes the request back", async () => {
    const family = { overview: outside };
    const me = { status: "pending", role: "妈妈", guardian: false } as const;
    serve(
      family,
      http.post("/api/v1/family/join", ({ response }) => {
        family.overview = { ...outside, me };
        server.use(failing("/api/v1/family"));
        return response(200).json(me);
      }),
      http.delete("/api/v1/family/join", ({ response }) => {
        family.overview = outside;
        return response(204).empty();
      }),
    );
    openFamily();
    await userEvent.click(await screen.findByRole("radio", { name: "妈妈" }));
    await press(screen, "申请加入");
    await press(screen, "重试");
    await press(screen, "撤回申请");
    expect(await screen.findByRole("heading", { name: "加入家庭中心" })).toBeVisible();
    expect(writes).toEqual([["POST /api/v1/family/join", { role: "妈妈" }], ["DELETE /api/v1/family/join"]]);
  });

  it("recovers a family without members with its code, also for someone still waiting to join", async () => {
    const me = { status: "pending", role: "外婆", guardian: false } as const;
    const family = { overview: { ...outside, recoveryRequired: true, me } as FamilyOverview };
    serve(
      family,
      http.post("/api/v1/family/recover", async ({ request, response }) => {
        if ((await request.json()).code !== "right-code") return response.untyped(refuse(403, "forbidden"));
        family.overview = familyOverview({ babies: [] });
        return response(204).empty();
      }),
    );
    openFamily();
    const code = await screen.findByLabelText("家庭恢复码");
    await userEvent.type(code, "wrong-code");
    await userEvent.click(screen.getByRole("radio", { name: "外婆" }));
    await press(screen, "恢复家庭");
    expect(await screen.findByText("恢复码无效，或家庭中已有成员。")).toBeVisible();
    await userEvent.clear(code);
    await userEvent.type(code, "right-code");
    await press(screen, "恢复家庭");
    expect(await screen.findByRole("heading", { name: "还没有宝宝" })).toBeVisible();
    expect(writes).toEqual(
      ["wrong-code", "right-code"].map((tried) => ["POST /api/v1/family/recover", { code: tried, role: "外婆" }]),
    );
  });

  it("gives a guardian a recovery code, and takes the present one out of use", async () => {
    serve(
      { overview: familyOverview({ babies: [] }) },
      http.post("/api/v1/family/recovery-code", ({ response }) => response(200).json({ code: "fixture-code" })),
      accepted,
    );
    openFamily();
    await press(screen, "家庭恢复码");
    await press(screen, "停用现有恢复码");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await press(screen, "家庭恢复码");
    await press(screen, "生成新恢复码");
    expect(await screen.findByText("fixture-code")).toBeVisible();
    expect(writes).toEqual([["DELETE /api/v1/family/recovery-code"], ["POST /api/v1/family/recovery-code"]]);
  });
});

describe("members", () => {
  const aunt = {
    accountId: "user:aunt",
    username: "aunt",
    role: "外婆",
    revision: "first",
    requestedAt: "2026-10-12T00:00:00Z",
  };
  const person = (username: string, role: string, guardian: boolean) => ({
    accountId: `user:${username}`,
    username,
    role,
    guardian,
    joinedAt: "2026-10-01T00:00:00Z",
    active: true,
  });

  it("approves the request the guardian saw, not one changed since, also before there is a baby", async () => {
    const babies: FamilyOverview["babies"] = [];
    const family = { overview: familyOverview({ babies, requests: [aunt] }) };
    serve(
      family,
      http.post("/api/v1/family/requests/{accountId}/approve", async ({ request, response }) => {
        if ((await request.json()).revision === "first") {
          family.overview = familyOverview({ babies, requests: [{ ...aunt, role: "舅舅", revision: "second" }] });
          return response.untyped(refuse(409, "request_changed"));
        }
        family.overview = familyOverview({ babies });
        return response(200).json(person("aunt", "舅舅", false));
      }),
    );
    openFamily();
    await press(screen, "同意");
    expect(await screen.findByText("申请已变更，请核对最新申请后再同意")).toBeVisible();
    await screen.findByText(/^想以“舅舅”的身份加入/);
    await press(screen, "同意");
    expect(await screen.findByText("舅舅已加入家庭")).toBeVisible();
    expect(screen.queryByRole("button", { name: "同意" })).toBeNull();
    const path = "POST /api/v1/family/requests/user:aunt/approve";
    expect(writes).toEqual([
      [path, { revision: "first" }],
      [path, { revision: "second" }],
    ]);
  });

  const member = "/api/v1/family/members";
  it.each<{ of: string; item: string; asks?: string; sure?: string; sent: unknown[]; said?: string }>([
    {
      of: "grandma",
      item: "设为家长",
      sent: [`PATCH ${member}/user:grandma`, { guardian: true }],
      said: "grandma现在是家长",
    },
    { of: "dad", item: "改为亲友", sent: [`PATCH ${member}/user:dad`, { guardian: false }], said: "dad现在是亲友" },
    {
      of: "grandma",
      item: "移出家庭",
      asks: "TA 添加的照片、记录和留言都会保留。",
      sure: "移出",
      sent: [`DELETE ${member}/user:grandma`],
    },
    {
      of: "mom",
      item: "退出家庭",
      asks: "你添加的内容会留在频道里。之后可以再申请加入。",
      sure: "退出",
      sent: ["POST /api/v1/family/leave"],
    },
  ])("$item", async ({ of, item, asks, sure, sent, said }) => {
    const members = [person("mom", "妈妈", true), person("dad", "爸爸", true), person("grandma", "外婆", false)];
    serve({ overview: familyOverview({ members }) }, accepted);
    openFamily({ intent: { board: "family" } });
    await choose(screen, `${of}的操作`, item);
    if (asks) {
      expect(await screen.findByText(asks)).toBeVisible();
      await press(screen, "取消");
      await choose(screen, `${of}的操作`, item);
      await press(screen, sure!);
    }
    await waitFor(() => expect(writes).toEqual([sent]));
    if (said) expect(await screen.findByText(said)).toBeVisible();
  });

  it("changes one's own role, and rejects a request to join", async () => {
    serve({ overview: familyOverview({ requests: [aunt] }) }, accepted);
    openFamily({ intent: { board: "family" } });
    await choose(screen, "mom的操作", "修改我的称呼");
    const role = await screen.findByRole("textbox", { name: "你在家里是" });
    await userEvent.clear(role);
    await userEvent.type(role, "阿妈{Enter}");
    await waitFor(() => expect(writes).toEqual([["PATCH /api/v1/family/me", { role: "阿妈" }]]));
    await press(screen, "拒绝");
    await waitFor(() => expect(writes[1]).toEqual(["DELETE /api/v1/family/requests/user:aunt"]));
  });

  it("offers someone who is no guardian nothing that only a guardian may do", async () => {
    const me = { status: "member", role: "妈妈", guardian: false } as const;
    serve({ overview: familyOverview({ me, requests: [aunt] }), records: [familyRecord()] });
    openFamily();
    await screen.findByText("今天第一次笑出了声");
    // The record is grandma's.
    for (const name of ["添加宝宝", "家庭恢复码", "编辑宝宝资料", "更多操作"])
      expect(screen.queryByRole("button", { name })).toBeNull();
    await openBoard("家人");
    expect(await screen.findByRole("button", { name: "mom的操作" })).toBeInTheDocument();
    for (const name of ["grandma的操作", "同意"]) expect(screen.queryByRole("button", { name })).toBeNull();
  });
});

describe("babies", () => {
  it("adds one, and keeps the channel on show when the family cannot be read again", async () => {
    const family = { overview: familyOverview() };
    serve(
      family,
      http.post("/api/v1/family/babies", ({ response }) => {
        family.overview = twoBabies();
        server.use(failing("/api/v1/family"));
        return response(201).json(second);
      }),
    );
    openFamily();
    await press(screen, "添加宝宝");
    const dialog = await dialogOf("添加宝宝");
    await userEvent.type(dialog.getByLabelText("姓名"), "二宝 ");
    await userEvent.click(dialog.getByRole("radio", { name: "男孩" }));
    fireEvent.change(dialog.getByLabelText("出生日"), { target: { value: "2026-09-01" } });
    await press(dialog, "添加");
    const retry = await screen.findByRole("button", { name: "重试读取" });
    expect(await sideOf("小米粒")).toBeVisible();
    await userEvent.click(retry);
    await press(screen, "二宝");
    expect(await sideOf("二宝")).toBeVisible();
    expect(await screen.findByRole("heading", { name: "还没有记录" })).toBeVisible();
    expect(writes).toEqual([
      ["POST /api/v1/family/babies", { name: "二宝", nickname: "", sex: "male", birthDate: "2026-09-01", version: 0 }],
    ]);
  });

  it("changes the picture, then the profile over the version that gave", async () => {
    const family = { overview: familyOverview() };
    let tries = 0;
    const changed = (overrides: Parameters<typeof familyBaby>[0]) => {
      family.overview = familyOverview({ babies: [familyBaby(overrides)] });
      return family.overview.babies[0];
    };
    serve(
      family,
      http.put("/api/v1/family/babies/{babyId}/avatar", ({ response }) =>
        response(200).json(changed({ avatarVersion: 1, version: 2 })),
      ),
      http.patch("/api/v1/family/babies/{babyId}", ({ response }) =>
        ++tries === 1
          ? response.untyped(refuse(503, "family_unavailable"))
          : response(200).json(changed({ nickname: "小米", version: 3 })),
      ),
    );
    openFamily();
    await press(screen, "编辑宝宝资料");
    const dialog = await dialogOf("宝宝资料");
    const element = screen.getByRole("dialog");
    expect(element.querySelector("img")).toBeNull();
    const face = new File(["x"], "face.png", { type: "image/png" });
    await userEvent.upload(element.querySelector("input[type=file]")!, face);
    await waitFor(() =>
      expect(element.querySelector("img")).toHaveAttribute("src", "/api/v1/family/babies/baby_1/avatar?v=1"),
    );
    const nickname = dialog.getByLabelText("小名（可选）");
    await userEvent.clear(nickname);
    await userEvent.type(nickname, "小米");
    await press(dialog, "保存");
    expect(await dialog.findByText(unavailable)).toBeVisible();
    await press(dialog, "保存");
    expect(await screen.findByRole("button", { name: "小米" })).toBeVisible();
    const fields = { name: "小米粒", nickname: "小米", sex: "female", birthDate: "2026-03-15", version: 2 };
    const save = ["PATCH /api/v1/family/babies/baby_1", fields];
    expect(writes).toEqual([["PUT /api/v1/family/babies/baby_1/avatar", { file: "face.png" }], save, save]);
  });

  it("deletes a channel only by the baby's name, shows another, and brings it back", async () => {
    const family = { overview: twoBabies() };
    serve(
      family,
      http.delete("/api/v1/family/babies/{babyId}", ({ response }) => {
        family.overview = familyOverview({ babies: [second], deletedBabies: [familyBaby()] });
        return response(204).empty();
      }),
      http.post("/api/v1/family/babies/{babyId}/restore", ({ response }) => {
        family.overview = twoBabies();
        return response(200).json(familyBaby());
      }),
    );
    openFamily();
    await press(screen, "编辑宝宝资料");
    const remove = async (name: string) => {
      await press(screen, "删除频道");
      const question = await dialogOf("删除小米粒的频道");
      await userEvent.type(question.getByRole("textbox"), name);
      await press(question, "删除");
    };
    await remove("小米");
    expect(await screen.findByText("输入的姓名不一致，没有删除。")).toBeVisible();
    expect(writes).toEqual([]);
    await remove("小米粒");
    const said = "已删除小米粒的频道，15 天内可以在左栏底部的“最近删除”中恢复";
    expect(await screen.findByText(said)).toBeVisible();
    expect(await sideOf("二宝")).toBeVisible();

    await press(screen, "最近删除的宝宝");
    await press(await dialogOf("最近删除的宝宝"), "恢复");
    expect(await screen.findByText("已恢复小米粒的频道")).toBeVisible();
    expect(await sideOf("小米粒")).toBeVisible();
    const channel = "/api/v1/family/babies/baby_1";
    expect(writes).toEqual([[`DELETE ${channel}?name=小米粒`], [`POST ${channel}/restore`]]);
  });

  it("shows who the baby is, what is due and the records in their month of life", async () => {
    const dose = (name: string, number: number, dueDate: string) => ({
      code: name,
      name,
      dose: number,
      programme: true,
      ageLabel: "4月龄",
      dueDate,
      status: "available" as const,
    });
    serve({
      records: [
        familyRecord(),
        familyRecord({ id: "rec_2", kind: "measurement", text: "", measurement: { heightCm: 66, weightKg: 7.2 } }),
      ],
      // The second came due long ago: most likely given and not recorded.
      schedule: { ...emptySchedule, doses: [dose("百白破疫苗", 2, "2026-10-02"), dose("卡介苗", 1, "2026-03-15")] },
    });
    openFamily();
    const side = await sideOf("小米粒");
    expect(within(side).getByRole("heading", { name: "小米粒米米" })).toBeVisible();
    expect(side).toHaveTextContent("7 个月 14 天2026年3月15日出生");
    expect(await within(side).findByRole("button", { name: "记录百白破疫苗第 2 剂" })).toHaveTextContent("可以接种");
    expect(within(side).queryByRole("button", { name: "记录卡介苗第 1 剂" })).toBeNull();
    expect(within(side).getByText("另有 1 剂没有记录，打过的可以补记")).toBeVisible();
    const month = await screen.findByRole("region", { name: "7 个月" });
    expect(within(month).getByText("今天第一次笑出了声")).toBeInTheDocument();
    // 66 cm at 7 months 13 days lies between the fixture's P25 and P50.
    const measurement = within(month).getByText("身长").closest("article")!;
    expect(within(measurement).getByText("7.20")).toBeInTheDocument();
    expect(await within(measurement).findByText("P25—P50")).toBeInTheDocument();
  });

  it.each([
    ["2026-10-01", "距满月还有 20 天"],
    ["2025-11-01", "距周岁还有 20 天"],
    ["2024-11-01", "距 2 岁生日还有 20 天"],
  ])("counts down to the next big day of a baby born on %s", async (birthDate, said) => {
    serve({ overview: familyOverview({ babies: [familyBaby({ birthDate })] }) });
    openFamily();
    expect(await sideOf("小米粒")).toHaveTextContent(said);
    // A window too narrow for the side panel says the same above the boards;
    // jsdom has no container queries, so the line stays hidden here.
    expect(screen.getByText(`7 个月 14 天 · ${said}`)).not.toBeVisible();
  });
});

describe("desktop notices", () => {
  it("open a board of the channel shown, or of another baby, who may be new", async () => {
    const family = { overview: familyOverview() };
    serve(family);
    const onIntentHandled = vi.fn();
    const join = { board: "family" } as const;
    const { ask } = openFamily({ intent: join, onIntentHandled });
    expect(await sideOf("小米粒")).toBeVisible();
    await waitFor(() => expect(shownBoard()).toBe("家人"));
    await waitFor(() => expect(onIntentHandled.mock.calls).toEqual([[join]]));

    // 相册 names no board for the photos that joined: they are on the timeline.
    const photos = { babyId: "baby_1" };
    ask(photos);
    await waitFor(() => expect(shownBoard()).toBe("时间线"));

    family.overview = twoBabies();
    server.use(failing("/api/v1/family"));
    const vaccines = { babyId: second.id, board: "vaccines" } as const;
    ask(vaccines);
    await press(screen, "重试");
    expect(await sideOf("二宝")).toBeVisible();
    expect(shownBoard()).toBe("疫苗");
    await waitFor(() => expect(onIntentHandled.mock.calls).toEqual([[join], [photos], [vaccines]]));

    // Choosing another baby opens its timeline, as it always does.
    await press(screen, "米米");
    expect(await sideOf("小米粒")).toBeVisible();
    expect(shownBoard()).toBe("时间线");
  });

  it("change the board behind a record being written, which then shows on the timeline", async () => {
    const saved = familyRecord({
      authorId: "user:mom",
      authorName: "mom",
      text: "第一次自己吃饭",
      occurredOn: "2026-10-12",
    });
    serve(
      {},
      http.post("/api/v1/family/babies/{babyId}/records", ({ response }) => response(201).json(saved)),
    );
    const { ask } = openFamily();
    const editor = await compose("日志");
    const text = editor.getByLabelText("内容");
    await userEvent.type(text, "第一次自己吃饭");
    ask({ board: "family" });
    await waitFor(() => expect(shownBoard()).toBe("家人"));
    expect(text).toBeInTheDocument();
    expect(text).toHaveValue("第一次自己吃饭");
    await press(editor, "保存");
    await waitFor(() => expect(shownBoard()).toBe("时间线"));
  });

  it.each([
    { name: "a record", open: () => compose("日志") },
    {
      name: "the vaccine plan",
      open: async () => {
        await openBoard("疫苗");
        await press(screen, "自费疫苗");
      },
    },
    { name: "the baby's profile", open: () => press(screen, "编辑宝宝资料") },
  ])("wait with another baby's channel until $name open here is done with", async ({ open }) => {
    serve({ overview: twoBabies() });
    const onIntentHandled = vi.fn();
    const { ask } = openFamily({ onIntentHandled });
    await sideOf("小米粒");
    await open();
    const dialog = await screen.findByRole("dialog");
    ask({ babyId: second.id });
    await act(() => new Promise((settle) => setTimeout(settle, 50)));
    expect(dialog).toBeInTheDocument();
    expect(onIntentHandled).not.toHaveBeenCalled();
    await press(within(dialog), "取消");
    expect(await sideOf("二宝")).toBeVisible();
  });

  it("keep what is typed on the boards, each baby's and record's its own", async () => {
    serve({ overview: twoBabies(), records: [familyRecord(), familyRecord({ id: "rec_2" })] });
    const { ask } = openFamily();
    await userEvent.type(await journal(), "今天去了公园");
    const [one, other] = (await screen.findAllByRole("article")).map((record) => within(record));
    await press(one, "留言");
    await userEvent.type(one.getByRole("textbox", { name: "留言" }), "笑得真");
    await press(other, "留言");
    expect(other.getByRole("textbox", { name: "留言" })).toHaveValue("");
    ask({ board: "family" });
    await screen.findByRole("heading", { name: "留言墙" });
    const letter = screen.getByRole("textbox", { name: "留言" });
    expect(letter).toHaveValue("");
    await userEvent.type(letter, "等你长大");

    ask({ babyId: second.id });
    expect(await sideOf("二宝")).toBeVisible();
    expect(await journal()).toHaveValue("");
    await press(screen, "米米");
    expect(await sideOf("小米粒")).toBeVisible();
    expect(await journal()).toHaveValue("今天去了公园");
    expect(await screen.findByRole("textbox", { name: "留言" })).toHaveValue("笑得真");
    await openBoard("家人");
    expect(await screen.findByRole("textbox", { name: "留言" })).toHaveValue("等你长大");
  });
});

it("sends an entry again under its key, one written on under another, and clears it once saved", async () => {
  const answers: Array<() => void> = [];
  serve(
    {},
    http.post("/api/v1/family/babies/{babyId}/records", async ({ response }) => {
      await new Promise<void>((answer) => answers.push(answer));
      return response(201).json(familyRecord({ id: `rec_${answers.length}` }));
    }),
  );
  openFamily();
  const send = async (more: string) => {
    await userEvent.type(await journal(), more + ctrlEnter);
    const sent = writes.length;
    await waitFor(() => expect(answers).toHaveLength(sent));
    // The line is there again, ready to send, after another board.
    await openBoard("家人");
    await openBoard("时间线");
  };
  await send("去了公园");
  await send("");
  await send("，看了鸭子");
  const saved = (text: string, requestKey: string) => [
    "POST /api/v1/family/babies/baby_1/records",
    { kind: "journal", text, occurredOn: "2026-10-12", requestKey },
  ];
  const [first, , last] = writes.map(([, body]) => (body as { requestKey: string }).requestKey);
  expect(first).toMatch(/^[0-9a-f-]{36}$/);
  expect(last).not.toBe(first);
  expect(writes).toEqual([saved("去了公园", first), saved("去了公园", first), saved("去了公园，看了鸭子", last)]);

  // The first two were answered for a text that is no longer there.
  answers[0]();
  answers[1]();
  await act(() => new Promise((settle) => setTimeout(settle, 50)));
  expect(await journal()).toHaveValue("去了公园，看了鸭子");
  await openBoard("家人");
  // A record begun meanwhile stays open.
  const editor = await compose("日志");
  const text = editor.getByLabelText("内容");
  await userEvent.type(text, "尚未提交");
  answers[2]();
  await act(() => new Promise((settle) => setTimeout(settle, 50)));
  expect(text).toBeInTheDocument();
  expect(text).toHaveValue("尚未提交");
  await press(editor, "取消");
  await press(screen, "放弃");
  await openBoard("时间线");
  expect(await journal()).toHaveValue("");
});
