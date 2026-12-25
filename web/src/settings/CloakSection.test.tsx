import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import type {
  CloakCase,
  CloakMailbox,
  CloakMailboxFields,
  CloakProfileEdit,
  CloakProfileFields,
  CloakStatus,
} from "../api.generated";
import { WebosController } from "../assistant/webosControl";
import { blankSecret } from "../desktop/desktopPicture";
import { session } from "../test/fixtures";
import { apiError, http, server } from "../test/server";
import { CloakSection } from "./CloakSection";

const ben: CloakStatus = {
  mailbox: "ben@mail.test",
  note: "只列出你自己和你代管的孩子的档案。",
  profiles: [
    {
      id: "p-ben",
      name: "Ben Sample",
      state: "TX",
      stateName: "Texas",
      minor: false,
      mine: true,
      active: true,
      channel: {
        law: "Texas Data Privacy and Security Act",
        universal: false,
        dropFirst: false,
        legalReview: false,
        reviewBy: "2027-06-01",
        note: "信按 Texas Data Privacy and Security Act 写。",
      },
      cases: [
        {
          broker: "truthfinder",
          brokerName: "TruthFinder, LLC",
          label: "没回（2027-01-28 到期）",
          sentAt: "2026-12-14T17:00:00Z",
          overdue: true,
          reviews: 0,
          updated: "2026-12-14T17:00:00Z",
        },
        {
          broker: "beenverified",
          brokerName: "BeenVerified",
          label: "已删（经纪商回报）",
          outcome: "deleted",
          overdue: false,
          reviews: 0,
          updated: "2026-12-20T17:00:00Z",
        },
        {
          broker: "zoominfo",
          brokerName: "ZoomInfo",
          label: "等你点确认链接",
          outcome: "verify_link",
          overdue: false,
          reviews: 0,
          updated: "2026-12-21T17:00:00Z",
        },
      ],
      unsentBrokers: 5,
      ledgerNote:
        "账本里有 1 行读不出来（可能是磁盘满了时只写了一半），已经原样另存，其余记录照常；那几行记的事没有算进这里的状态。",
      tasks: [
        {
          broker: "epsilon",
          brokerName: "Epsilon Data Management, LLC",
          channel: "form",
          url: "https://legal.epsilon.com/dsr/",
        },
      ],
    },
  ],
  todo: [
    { profile: "p-ben", name: "Ben Sample", broker: "truthfinder", what: "TruthFinder, LLC 过了期限没回信。" },
    {
      profile: "p-ben",
      name: "Ben Sample",
      broker: "epsilon",
      what: "去 Epsilon Data Management, LLC 的网页表单提交删除请求（它不收邮件）。",
      url: "https://legal.epsilon.com/dsr/",
    },
  ],
};

const kept: CloakMailbox = {
  address: "ben@gmail.com",
  username: "ben@gmail.com",
  smtpHost: "smtp.gmail.com",
  smtpPort: 465,
  smtpSecurity: "tls",
  imapHost: "imap.gmail.com",
  imapPort: 993,
  trustedAuthServId: "mx.google.com",
  updated: "2026-12-14T17:00:00Z",
};

const benProfile: CloakProfileEdit = {
  id: "p-ben",
  minor: false,
  name: "Ben Sample",
  state: "TX",
  formerNames: ["Ben Oldname"],
  addresses: [{ line: "1 Sample Rd", city: "Austin", state: "TX", zip: "73301", from: "2019", to: "" }],
  phones: ["+1 512 555 0100"],
  emails: [],
};

// serve answers the cloak as the Product Service would and records what the page sent.
// A broker's reply, with words that would be a link on a page.
const reply = {
  id: "m9",
  kind: "reply" as const,
  broker: "zoominfo",
  brokerName: "ZoomInfo",
  at: "2026-12-16T17:00:00Z",
  from: "privacy@zoominfo.example",
  subject: "Re: Request to delete personal information",
  kept: true,
  text: 'Your information has been deleted.\n<a href="https://zoominfo.example/confirm">Confirm here</a>',
};

// One nothing showed to be the broker's: what it asks is not to be done.
const forged = {
  ...reply,
  id: "m12",
  at: "2026-12-17T17:00:00Z",
  subject: "Action required",
  unverified: true,
  text: "Confirm your identity at http://verify-zoominfo.example/ with your card number.",
};

function serve(status: CloakStatus | null, initial: CloakMailbox | null) {
  let mailbox = initial;
  const sent: {
    saved: CloakMailboxFields[];
    checks: number;
    deleted: number;
    profiles: CloakProfileFields[];
    done: Record<string, string>[];
  } = {
    saved: [],
    checks: 0,
    deleted: 0,
    profiles: [],
    done: [],
  };
  const doneCases: Record<string, Pick<CloakCase, "label" | "outcome">> = {
    not_doing: { label: "你决定不办", outcome: "not_doing" },
    clicked_link: { label: "你点过确认链接，等处理", outcome: "link_clicked" },
  };
  const wording = (fields: CloakProfileFields) =>
    `我（ben）同意 A-NAS 用 ${fields.name} 的档案（${fields.state}）寄删除信。`;
  server.use(
    http.post("/api/v1/cloak/profile/consent", async ({ request, response }) =>
      response(200).json({ text: wording(await request.json()) }),
    ),
    http.put("/api/v1/cloak/profile", async ({ request, response }) => {
      const body = await request.json();
      if (body.consent !== wording(body)) return response(422).json(apiError("invalid_profile"));
      sent.profiles.push(body);
      return response(200).json({ ...benProfile, name: body.name, state: body.state });
    }),
    http.get("/api/v1/cloak/profiles/{profileID}", ({ response }) => response(200).json(benProfile)),
    http.get("/api/v1/cloak/profiles/{profileID}/mail", ({ response }) =>
      response(200).json({
        mail: [
          (({ text: _text, ...listed }) => listed)(forged),
          (({ text: _text, ...listed }) => listed)(reply),
          {
            id: "m3",
            kind: "letter",
            broker: "zoominfo",
            brokerName: "ZoomInfo",
            at: "2026-12-14T17:00:00Z",
            from: "ben@gmail.com",
            to: "privacy@zoominfo.example",
            subject: "Request to delete personal information",
            kept: true,
          },
        ],
      }),
    ),
    http.get("/api/v1/cloak/profiles/{profileID}/mail/{mailID}", ({ params, response }) =>
      params.mailID === "m9"
        ? response(200).json(reply)
        : params.mailID === "m12"
          ? response(200).json(forged)
          : response(404).json(apiError("cloak_profile_not_found")),
    ),
    http.post("/api/v1/cloak/profiles/{profileID}/done", async ({ params, request, response }) => {
      const body = await request.json();
      sent.done.push({ profile: params.profileID, ...body });
      return response(200).json({
        broker: body.broker,
        brokerName: body.broker,
        ...doneCases[body.what],
        overdue: false,
        reviews: 0,
        updated: "2026-12-22T09:00:00Z",
      });
    }),
    http.get("/api/v1/cloak/status", ({ response }) =>
      status ? response(200).json(status) : response(503).json(apiError("cloak_unavailable")),
    ),
    http.get("/api/v1/cloak/mailbox", ({ response }) =>
      mailbox ? response(200).json(mailbox) : response(404).json(apiError("cloak_mailbox_not_found")),
    ),
    http.put("/api/v1/cloak/mailbox", async ({ request, response }) => {
      const body = await request.json();
      sent.saved.push(body);
      const { password: _password, ...shown } = body;
      mailbox = { ...shown, updated: "2026-12-14T18:00:00Z" };
      return response(200).json(mailbox);
    }),
    http.post("/api/v1/cloak/mailbox/check", ({ response }) => {
      sent.checks++;
      return response(200).json({
        smtp: { ok: true },
        imap: {
          ok: false,
          problem: "服务器不接受这个用户名和密码。多数邮箱要用专门生成的应用专用密码，而不是登录密码。",
        },
      });
    }),
    http.delete("/api/v1/cloak/mailbox", ({ response }) => {
      sent.deleted++;
      mailbox = null;
      return response(204).empty();
    }),
  );
  return sent;
}

// What VNAS's desktop tools read of the page: both snapshots, and the words left in a picture of
// it, where the drawn copy of a field holds its value as an attribute.
async function vnasReads(control: WebosController) {
  const read = async (full: boolean) => ((await control.run("snapshot", { full })) as { snapshot: string }).snapshot;
  const drawn = document.body.cloneNode(true) as HTMLElement;
  const fields = document.body.querySelectorAll("input, textarea");
  drawn.querySelectorAll("input, textarea").forEach((copy, index) => {
    copy.setAttribute("value", (fields[index] as HTMLInputElement).value);
  });
  for (const element of drawn.querySelectorAll("*")) blankSecret(element);
  return { brief: await read(false), full: await read(true), picture: drawn.outerHTML };
}

describe("Settings → 隐形斗篷", () => {
  beforeEach(() => {
    setSession(session());
    // Radix's toggle group in the dialog sizes itself with ResizeObserver, which jsdom lacks.
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {
          /* no layout in jsdom */
        }
        unobserve() {
          /* none */
        }
        disconnect() {
          /* none */
        }
      },
    );
  });
  afterEach(() => {
    setSession();
    vi.unstubAllGlobals();
  });

  it("says so while the device has the cloak off", async () => {
    serve(null, null);
    render(<CloakSection />);
    expect(await screen.findByText("这台 NAS 没有打开隐形斗篷")).toBeInTheDocument();
  });

  it("shows where each broker stands and what waits, and changes nothing itself", async () => {
    serve(ben, kept);
    render(<CloakSection />);

    const group = await screen.findByRole("region", { name: "Ben Sample（Texas）" });
    expect(within(group).getByText("未经律师审阅")).toBeInTheDocument();
    expect(within(group).getByText("没回（2027-01-28 到期）")).toBeInTheDocument();
    expect(within(group).getByText("已删（经纪商回报）")).toBeInTheDocument();
    expect(within(group).getByText("还有 5 家没寄信")).toBeInTheDocument();
    expect(within(group).getByText("账本有几行读不出来")).toBeInTheDocument();
    // A broker that takes no email is a link to its own page, in the ledger and in what waits.
    expect(within(group).getByText("不收邮件，要你去它的网页表单提交")).toBeInTheDocument();
    expect(within(group).getByRole("link", { name: "去这家点一下" })).toHaveAttribute(
      "href",
      "https://legal.epsilon.com/dsr/",
    );
    const todo = screen.getByRole("region", { name: "等你做的事" });
    expect(within(todo).getByText("TruthFinder, LLC 过了期限没回信。")).toBeInTheDocument();
    const links = within(todo).getAllByRole("link", { name: "去这家点一下" });
    expect(links).toHaveLength(1);
    expect(links[0]).toHaveAttribute("href", "https://legal.epsilon.com/dsr/");
    expect(links[0]).toHaveAttribute("rel", "noopener noreferrer");
    expect(screen.getByText("ben@gmail.com")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /寄|发送/ })).not.toBeInTheDocument();
  });

  it("keeps a new mailbox with its provider's servers and checks it right away", async () => {
    const sent = serve(ben, null);
    const user = userEvent.setup();
    render(<CloakSection />);

    await user.click(await screen.findByRole("button", { name: "填写" }));
    const dialog = await screen.findByRole("dialog", { name: "填写发信邮箱" });
    await user.type(within(dialog).getByLabelText("邮箱地址"), "ben@gmail.com");
    await user.type(within(dialog).getByLabelText("应用专用密码"), "abcd efgh ijkl mnop");
    await user.click(within(dialog).getByRole("button", { name: "保存" }));

    expect(await screen.findByText("不能登录")).toBeInTheDocument();
    expect(screen.getByText("能登录")).toBeInTheDocument();
    expect(screen.getByText(/应用专用密码，而不是登录密码/)).toBeInTheDocument();
    expect(sent.saved).toEqual([
      {
        address: "ben@gmail.com",
        displayName: "",
        username: "ben@gmail.com",
        password: "abcd efgh ijkl mnop",
        smtpHost: "smtp.gmail.com",
        smtpPort: 465,
        smtpSecurity: "tls",
        imapHost: "imap.gmail.com",
        imapPort: 993,
        trustedAuthServId: "mx.google.com",
      },
    ]);
    expect(sent.checks).toBe(1);
    expect(screen.queryByText("abcd efgh ijkl mnop")).not.toBeInTheDocument();
  });

  it("starts 其他 from no servers rather than the last provider's", async () => {
    const sent = serve(ben, null);
    const user = userEvent.setup();
    render(<CloakSection />);

    await user.click(await screen.findByRole("button", { name: "填写" }));
    const dialog = await screen.findByRole("dialog", { name: "填写发信邮箱" });
    await user.type(within(dialog).getByLabelText("邮箱地址"), "ben@mail.test");
    await user.type(within(dialog).getByLabelText("应用专用密码"), "test-app-password");
    await user.click(within(dialog).getByRole("radio", { name: "其他" }));
    expect(within(dialog).getByLabelText("SMTP 服务器")).toHaveValue("");
    expect(within(dialog).getByLabelText("信任的验证服务器（可不填）")).toHaveValue("");
    await user.type(within(dialog).getByLabelText("SMTP 服务器"), "smtp.mail.test");
    await user.type(within(dialog).getByLabelText("IMAP 服务器"), "imap.mail.test");
    await user.click(within(dialog).getByRole("button", { name: "保存" }));

    await screen.findByText("不能登录");
    expect(sent.saved[0]).toMatchObject({
      smtpHost: "smtp.mail.test",
      smtpPort: 465,
      imapHost: "imap.mail.test",
      imapPort: 993,
      trustedAuthServId: "",
    });
  });

  it("gives a custom mailbox its own servers back after trying a preset", async () => {
    const custom: CloakMailbox = {
      address: "ben@mail.test",
      username: "ben@mail.test",
      smtpHost: "smtp.mail.test",
      smtpPort: 587,
      smtpSecurity: "starttls",
      imapHost: "imap.mail.test",
      imapPort: 993,
      updated: "2026-12-14T17:00:00Z",
    };
    const sent = serve(ben, custom);
    const user = userEvent.setup();
    render(<CloakSection />);

    await user.click(await screen.findByRole("button", { name: "修改" }));
    const dialog = await screen.findByRole("dialog", { name: "修改发信邮箱" });
    expect(within(dialog).getByRole("radio", { name: "其他" })).toBeChecked();
    await user.click(within(dialog).getByRole("radio", { name: "Gmail" }));
    expect(within(dialog).getByLabelText("信任的验证服务器（可不填）")).toHaveValue("mx.google.com");
    await user.click(within(dialog).getByRole("radio", { name: "其他" }));
    expect(within(dialog).getByLabelText("信任的验证服务器（可不填）")).toHaveValue("");
    await user.click(within(dialog).getByRole("button", { name: "保存" }));

    await screen.findByText("不能登录");
    expect(sent.saved[0]).toMatchObject({
      smtpHost: "smtp.mail.test",
      smtpPort: 587,
      smtpSecurity: "starttls",
      trustedAuthServId: "",
    });
  });

  it("leaves the password out when the member changes only the name brokers see", async () => {
    const sent = serve(ben, kept);
    const user = userEvent.setup();
    render(<CloakSection />);

    await user.click(await screen.findByRole("button", { name: "修改" }));
    const dialog = await screen.findByRole("dialog", { name: "修改发信邮箱" });
    expect(within(dialog).getByLabelText("应用专用密码")).not.toBeRequired();
    expect(dialog).toHaveTextContent("留空就不改");
    await user.type(within(dialog).getByLabelText("发件人名字（可不填）"), "Ben Sample");
    await user.click(within(dialog).getByRole("button", { name: "保存" }));

    await screen.findByText("不能登录");
    expect(sent.saved).toHaveLength(1);
    expect(sent.saved[0]).not.toHaveProperty("password");
    expect(sent.saved[0]).toMatchObject({ displayName: "Ben Sample", smtpHost: "smtp.gmail.com" });
  });

  it("asks for the password again when the provider changes", async () => {
    const sent = serve(ben, kept);
    const user = userEvent.setup();
    render(<CloakSection />);

    await user.click(await screen.findByRole("button", { name: "修改" }));
    const dialog = await screen.findByRole("dialog", { name: "修改发信邮箱" });
    expect(within(dialog).getByRole("radio", { name: "Gmail" })).toBeChecked();
    expect(dialog).not.toHaveTextContent("没有公开资料核实过");
    await user.click(within(dialog).getByRole("radio", { name: "iCloud" }));
    // No public source names iCloud's verifying server: no pass is believed.
    expect(dialog).toHaveTextContent("不信任何“发件验证通过”");
    expect(dialog).toHaveTextContent("没有公开资料核实过");
    const password = within(dialog).getByLabelText("应用专用密码");
    expect(password).toBeRequired();
    expect(dialog).toHaveTextContent("旧密码不会发给新的服务器");
    await user.click(within(dialog).getByRole("button", { name: "保存" }));
    expect(sent.saved).toHaveLength(0);
    // Back to the kept servers, the kept password will do again.
    await user.click(within(dialog).getByRole("radio", { name: "Gmail" }));
    expect(password).not.toBeRequired();
    await user.click(within(dialog).getByRole("radio", { name: "iCloud" }));
    await user.type(password, "icloud-app-password");
    await user.click(within(dialog).getByRole("button", { name: "保存" }));

    await screen.findByText("不能登录");
    expect(sent.saved[0]).toMatchObject({
      password: "icloud-app-password",
      smtpHost: "smtp.mail.me.com",
      smtpPort: 587,
      smtpSecurity: "starttls",
      trustedAuthServId: "",
    });
  });

  it("asks for the password again when the address changes", async () => {
    serve(ben, kept);
    const user = userEvent.setup();
    render(<CloakSection />);

    await user.click(await screen.findByRole("button", { name: "修改" }));
    const dialog = await screen.findByRole("dialog", { name: "修改发信邮箱" });
    const address = within(dialog).getByLabelText("邮箱地址");
    await user.clear(address);
    await user.type(address, "ben.new@gmail.com");
    expect(within(dialog).getByLabelText("应用专用密码")).toBeRequired();
  });

  it("forgets the mailbox after confirming", async () => {
    const sent = serve(ben, kept);
    const user = userEvent.setup();
    render(<CloakSection />);

    await user.click(await screen.findByRole("button", { name: "删除" }));
    const dialog = await screen.findByRole("dialog", { name: "删除发信邮箱" });
    expect(dialog).toHaveTextContent("已寄出的信和账本都留着");
    await user.click(within(dialog).getByRole("button", { name: "删除" }));

    expect(await screen.findByText("未填写")).toBeInTheDocument();
    expect(sent.deleted).toBe(1);
  });

  it("records what the member did themselves, with a reason when they will not", async () => {
    const sent = serve(ben, kept);
    const user = userEvent.setup();
    render(<CloakSection />);

    const group = await screen.findByRole("region", { name: "Ben Sample（Texas）" });
    // The link only Ben can click, and the form only he can fill in; nothing for the others.
    const [link, form] = within(group).getAllByRole("button", { name: "我办完了" });
    expect(within(group).getAllByRole("button", { name: "我办完了" })).toHaveLength(2);
    await user.click(form);
    let dialog = await screen.findByRole("dialog", { name: "Epsilon Data Management, LLC：我办完了" });
    expect(within(dialog).getByRole("radio", { name: "在它的网页提交了" })).toBeChecked();
    await user.click(within(dialog).getByRole("radio", { name: "不打算办了" }));
    const note = within(dialog).getByLabelText("为什么不办");
    expect(note).toBeRequired();
    await user.click(within(dialog).getByRole("button", { name: "记下来" }));
    expect(sent.done).toHaveLength(0);
    await user.type(note, "  已经在别处删过  ");
    await user.click(within(dialog).getByRole("button", { name: "记下来" }));
    await screen.findByText("Epsilon Data Management, LLC：你决定不办。已记进账本");
    expect(sent.done).toEqual([{ profile: "p-ben", broker: "epsilon", what: "not_doing", note: "已经在别处删过" }]);

    await user.click(link);
    dialog = await screen.findByRole("dialog", { name: "ZoomInfo：我办完了" });
    expect(within(dialog).getByRole("radio", { name: "点过确认链接" })).toBeChecked();
    expect(within(dialog).getByLabelText("说明（可不填）")).not.toBeRequired();
    // The page then shows where things stand as the device has it now.
    server.use(
      http.get("/api/v1/cloak/status", ({ response }) => response(200).json({ ...ben, todo: [], profiles: [] })),
    );
    await user.click(within(dialog).getByRole("button", { name: "记下来" }));
    await screen.findByText("ZoomInfo：你点过确认链接，等处理。已记进账本");
    expect(sent.done[1]).toEqual({ profile: "p-ben", broker: "zoominfo", what: "clicked_link", note: "" });
    await waitFor(() => expect(screen.queryByRole("region", { name: "等你做的事" })).not.toBeInTheDocument());
  });

  it("keeps the mail, the profile and the mailbox from VNAS, and what they are for from its hands", async () => {
    const trouble = "从 12月1日 起读不了你的发信邮箱：ben@gmail.com SERVERWORDS";
    serve({ ...ben, todo: [...ben.todo, { what: trouble }] }, { ...kept, displayName: "Ben Fromname" });
    const user = userEvent.setup();
    render(<CloakSection />);
    const control = new WebosController({ exclude: () => false, confirm: async () => true });
    const expectKept = async (region: string, ...words: string[]) => {
      const { brief, full, picture } = await vnasReads(control);
      expect(full).toContain(`region "${region}（VNAS 不能查看）"`);
      for (const word of words) {
        // The member does see it.
        expect(
          document.body.textContent?.includes(word) || screen.queryAllByDisplayValue(word, { exact: false }).length > 0,
        ).toBe(true);
        expect(brief).not.toContain(word);
        expect(full).not.toContain(word);
        expect(picture).not.toContain(word);
      }
      return full;
    };

    const group = await screen.findByRole("region", { name: "Ben Sample（Texas）" });
    await user.click(screen.getByRole("button", { name: "检查" }));
    await screen.findByText(/服务器不接受这个用户名和密码/);
    const page = await expectKept(
      "隐形斗篷的发信邮箱",
      "ben@gmail.com",
      "Ben Fromname",
      "smtp.gmail.com",
      "服务器不接受",
    );
    await expectKept("隐形斗篷里等你做的事", "SERVERWORDS");
    // The rest of the page it may read and point at: where each broker stands.
    expect(page).toContain("等你点确认链接");
    expect(page).toContain('button "往来邮件"');

    // The mail: the list, then a reply that anyone may have written.
    await user.click(within(group).getByRole("button", { name: "往来邮件" }));
    let dialog = await screen.findByRole("dialog", { name: "Ben Sample 的往来邮件" });
    await within(dialog).findByText("Action required");
    await expectKept("隐形斗篷的往来邮件", "Action required", "Request to delete personal information");
    await user.click(within(dialog).getAllByRole("button", { name: "看全文" })[0]);
    await screen.findByText(/verify-zoominfo/);
    const letter = await expectKept(
      "隐形斗篷的往来邮件",
      "Action required",
      "privacy@zoominfo.example",
      "verify-zoominfo",
    );
    expect(letter).not.toContain("返回列表");
    await user.keyboard("{Escape}");

    // The profile, filled in with what the device holds.
    await user.click(within(group).getByRole("button", { name: "修改档案" }));
    dialog = await screen.findByRole("dialog", { name: "修改档案" });
    await within(dialog).findByDisplayValue("1 Sample Rd");
    const form = await expectKept("隐形斗篷的档案", "Ben Oldname", "1 Sample Rd", "Austin", "73301", "+1 512 555 0100");
    expect(form).not.toContain("同意并保存");
    // Nor does a key it presses land in the form the member is typing in.
    within(dialog).getByLabelText("姓名").focus();
    await expect(control.run("press", { key: "Enter" })).rejects.toThrow("VNAS 不能查看或操作");
    await user.click(within(dialog).getByRole("button", { name: "取消" }));

    // The mailbox, and what the member did themselves.
    await user.click(screen.getByRole("button", { name: "修改" }));
    dialog = await screen.findByRole("dialog", { name: "修改发信邮箱" });
    await expectKept("隐形斗篷的发信邮箱", "ben@gmail.com", "Ben Fromname", "imap.gmail.com");
    await user.click(within(dialog).getByRole("button", { name: "取消" }));
    await user.click(within(group).getAllByRole("button", { name: "我办完了" })[0]);
    dialog = await screen.findByRole("dialog", { name: "ZoomInfo：我办完了" });
    await user.type(within(dialog).getByLabelText("说明（可不填）"), "RECEIPT-77");
    const done = await expectKept("隐形斗篷的办理记录", "RECEIPT-77");
    expect(done).not.toContain("记下来");
  });

  it("says when the mail cannot be read, and no longer that it is reading", async () => {
    serve(ben, kept);
    server.use(
      http.get("/api/v1/cloak/profiles/{profileID}/mail", ({ response }) =>
        response(500).json(apiError("cloak_failed")),
      ),
    );
    const user = userEvent.setup();
    render(<CloakSection />);

    await user.click(await screen.findByRole("button", { name: "往来邮件" }));
    const dialog = await screen.findByRole("dialog", { name: "Ben Sample 的往来邮件" });
    expect(await within(dialog).findByRole("alert")).toBeInTheDocument();
    expect(within(dialog).queryByText("正在读…")).not.toBeInTheDocument();
  });

  it("shows the letters and replies as text, and takes the ledger away", async () => {
    serve(ben, kept);
    const user = userEvent.setup();
    render(<CloakSection />);

    const group = await screen.findByRole("region", { name: "Ben Sample（Texas）" });
    expect(within(group).getByRole("link", { name: "导出账本" })).toHaveAttribute(
      "href",
      "/api/v1/cloak/profiles/p-ben/export",
    );
    await user.click(within(group).getByRole("button", { name: "往来邮件" }));
    const dialog = await screen.findByRole("dialog", { name: "Ben Sample 的往来邮件" });
    expect(await within(dialog).findAllByText("ZoomInfo 的回信")).toHaveLength(2);
    expect(within(dialog).getByText("寄给 ZoomInfo 的信")).toBeInTheDocument();
    expect(within(dialog).getByText("Action required").parentElement).toHaveTextContent(
      /^分不出真假 · Action required · /,
    );
    await user.click(within(dialog).getAllByRole("button", { name: "看全文" })[0]);
    // A reply that may be forged is not one to click through from the mailbox either.
    let suspect = await screen.findByRole("dialog", { name: "ZoomInfo 的回信" });
    expect(within(suspect).getByText(/可能是冒充的：先别点里面的链接/)).toBeInTheDocument();
    expect(within(suspect).queryByText(/到你自己的邮箱里打开这封信/)).not.toBeInTheDocument();
    await user.click(within(suspect).getByRole("button", { name: "返回列表" }));
    suspect = await screen.findByRole("dialog", { name: "Ben Sample 的往来邮件" });
    expect(within(suspect).getAllByText(/Request to delete personal information/)[0]).not.toHaveTextContent(
      "分不出真假",
    );
    await user.click(within(suspect).getAllByRole("button", { name: "看全文" })[1]);

    const shown = await screen.findByRole("dialog", { name: "ZoomInfo 的回信" });
    // The broker's words as they are: what would be a link on a page is text here.
    expect(within(shown).getByLabelText("邮件正文")).toHaveTextContent(
      '<a href="https://zoominfo.example/confirm">Confirm here</a>',
    );
    expect(within(shown).queryByRole("link")).not.toBeInTheDocument();
    expect(within(shown).getByText(/到你自己的邮箱里打开这封信/)).toBeInTheDocument();
    expect(within(shown).queryByText(/可能是冒充的/)).not.toBeInTheDocument();
    await user.click(within(shown).getByRole("button", { name: "返回列表" }));
    expect(await screen.findByRole("dialog", { name: "Ben Sample 的往来邮件" })).toBeInTheDocument();
  });

  it("makes no new child's profile in the first trial, and says why", async () => {
    const childNote = "这次试用先不新建孩子的档案：档案还没有生日。已经建好的孩子档案照旧能看、能改。";
    serve({ ...ben, profiles: [], childNote }, kept);
    const user = userEvent.setup();
    render(<CloakSection />);

    const profiles = await screen.findByRole("region", { name: "档案" });
    expect(within(profiles).getByText(childNote)).toBeInTheDocument();
    expect(within(profiles).queryByRole("button", { name: "添加" })).not.toBeInTheDocument();
    await user.click(within(profiles).getByRole("button", { name: "填写" }));
    const dialog = await screen.findByRole("dialog", { name: "填写我的档案" });
    expect(within(dialog).queryByRole("radio", { name: "我代管的孩子（未成年）" })).not.toBeInTheDocument();
  });

  it("lets a guardian add a child's profile when the device allows it", async () => {
    serve({ ...ben, profiles: [] }, kept);
    const user = userEvent.setup();
    render(<CloakSection />);

    const profiles = await screen.findByRole("region", { name: "档案" });
    await user.click(within(profiles).getByRole("button", { name: "添加" }));
    const dialog = await screen.findByRole("dialog", { name: "添加孩子的档案" });
    expect(within(dialog).getByRole("radio", { name: "我代管的孩子（未成年）" })).toBeChecked();
  });

  it("keeps a profile filled in here, with the consent the member read and ticked", async () => {
    const sent = serve({ ...ben, profiles: [] }, kept);
    const user = userEvent.setup();
    render(<CloakSection />);

    const profiles = await screen.findByRole("region", { name: "档案" });
    await user.click(within(profiles).getByRole("button", { name: "填写" }));
    const dialog = await screen.findByRole("dialog", { name: "填写我的档案" });
    expect(dialog).toHaveTextContent("不经过 VNAS");
    const save = within(dialog).getByRole("button", { name: "同意并保存" });
    await user.type(within(dialog).getByLabelText("姓名"), "Ben Sample");
    await user.type(within(dialog).getByLabelText(/现在住的州/), "tx");
    expect(
      await within(dialog).findByText("我（ben）同意 A-NAS 用 Ben Sample 的档案（TX）寄删除信。"),
    ).toBeInTheDocument();
    expect(save).toBeDisabled();
    await user.click(within(dialog).getByRole("checkbox"));
    expect(save).toBeEnabled();
    // A changed name is another consent: the tick goes until it is read again.
    await user.type(within(dialog).getByLabelText("姓名"), " Jr");
    expect(save).toBeDisabled();
    // The old wording is not there to be ticked while the new one is on its way.
    expect(within(dialog).queryByText(/用 Ben Sample 的档案/)).not.toBeInTheDocument();
    expect(await within(dialog).findByText(/Ben Sample Jr 的档案/)).toBeInTheDocument();
    expect(within(dialog).getByRole("checkbox")).not.toBeChecked();
    await user.click(within(dialog).getByRole("checkbox"));
    await user.click(save);

    expect(await screen.findByText("Ben Sample Jr 的档案已保存，同意已记进账本")).toBeInTheDocument();
    expect(sent.profiles).toEqual([
      {
        who: "self",
        name: "Ben Sample Jr",
        state: "TX",
        formerNames: [],
        phones: [],
        emails: [],
        addresses: [],
        consent: "我（ben）同意 A-NAS 用 Ben Sample Jr 的档案（TX）寄删除信。",
      },
    ]);
  });

  it("edits a profile with what it holds, which only this page shows", async () => {
    const sent = serve(ben, kept);
    const user = userEvent.setup();
    render(<CloakSection />);

    const group = await screen.findByRole("region", { name: "Ben Sample（Texas）" });
    expect(group).not.toHaveTextContent("Austin");
    await user.click(within(group).getByRole("button", { name: "修改档案" }));
    const dialog = await screen.findByRole("dialog", { name: "修改档案" });
    expect(await within(dialog).findByDisplayValue("1 Sample Rd")).toBeInTheDocument();
    expect(within(dialog).getByDisplayValue("Ben Oldname")).toBeInTheDocument();
    expect(within(dialog).queryByRole("group", { name: "这份档案是谁的" })).not.toBeInTheDocument();
    await user.click(await within(dialog).findByRole("checkbox"));
    await user.click(within(dialog).getByRole("button", { name: "同意并保存" }));

    await screen.findByText("Ben Sample 的档案已保存，同意已记进账本");
    expect(sent.profiles[0]).toMatchObject({
      profile: "p-ben",
      formerNames: ["Ben Oldname"],
      phones: ["+1 512 555 0100"],
      addresses: [{ line: "1 Sample Rd", city: "Austin", state: "TX", zip: "73301", from: "2019", to: "" }],
    });
    expect(sent.profiles[0]).not.toHaveProperty("who");
  });
});
