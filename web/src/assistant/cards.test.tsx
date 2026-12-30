import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { ApprovalCard, CloakCard, CommandCard, QuestionCard } from "./AssistantPanel";
import type { Approval } from "./api";

const base = { requestId: "req-3", sessionId: "0a1b2c3d", storedSessionId: "20261015_120000_abcdef", createdAt: 1 };

describe("cards for what the assistant asks", () => {
  it("shows a dangerous command and lets the member allow it once or for the conversation", () => {
    const onDecide = vi.fn(() => Promise.resolve());
    const approval: Approval = {
      ...base,
      kind: "command",
      status: "awaiting",
      command: { text: "rm -rf /nas/助手/旧草稿", description: "recursive delete", forSession: true },
    };
    render(<CommandCard approval={approval} onDecide={onDecide} />);
    expect(screen.getByText("VNAS 想运行一条命令：会删除整个文件夹")).toBeTruthy();
    expect(screen.getByText("rm -rf /nas/助手/旧草稿")).toBeTruthy();
    expect(screen.getByText(/个人空间与共享空间不会被改动/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "本对话中都允许" }));
    expect(onDecide).toHaveBeenCalledWith(true, true);
  });

  it("shows a script without Hermes's wrapper, and no conversation-wide choice when Hermes offers none", () => {
    const onDecide = vi.fn(() => Promise.resolve());
    const approval: Approval = {
      ...base,
      kind: "command",
      status: "awaiting",
      command: { text: "execute_code <<'PY'\nprint(1)\nPY", script: true },
    };
    render(<CommandCard approval={approval} onDecide={onDecide} />);
    expect(screen.getByText("VNAS 想运行一段代码")).toBeTruthy();
    expect(screen.getByText("print(1)")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "本对话中都允许" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "拒绝" }));
    expect(onDecide).toHaveBeenCalledWith(false, false);
  });

  it("collects an answer from a choice and from what the member writes", () => {
    const onAnswer = vi.fn(() => Promise.resolve());
    const approval: Approval = {
      ...base,
      requestId: "srq-00000000000b",
      kind: "question",
      status: "awaiting",
      questions: [
        { id: "q1", text: "放到哪个文件夹？", choices: ["照片 (Recommended)", "文档"] },
        { id: "q2", text: "改个名字吗？" },
      ],
    };
    render(<QuestionCard approval={approval} onAnswer={onAnswer} onSkip={() => Promise.resolve()} />);
    const send = screen.getByRole("button", { name: "回答" }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    // Hermes's own mark shows as a badge, not in the choice.
    expect(screen.queryByText(/Recommended/)).toBeNull();
    expect(screen.getByText("推荐")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^照片/ }));
    fireEvent.change(screen.getByLabelText("回答：改个名字吗？"), { target: { value: "爱弥斯头像.png" } });
    fireEvent.click(send);
    expect(onAnswer).toHaveBeenCalledWith({ q1: "照片", q2: "爱弥斯头像.png" });
  });

  it("answers as Hermes Desktop does: a choice or the text, and a list for several choices", () => {
    const onAnswer = vi.fn(() => Promise.resolve());
    const approval: Approval = {
      ...base,
      requestId: "srq-00000000000c",
      kind: "question",
      status: "awaiting",
      questions: [
        { id: "q1", text: "放到哪里？", choices: ["照片", "文档"] },
        { id: "q2", text: "哪些？", choices: ["猫", "狗"], multiSelect: true },
      ],
    };
    render(<QuestionCard approval={approval} onAnswer={onAnswer} onSkip={() => Promise.resolve()} />);
    fireEvent.click(screen.getByRole("button", { name: "照片" }));
    fireEvent.change(screen.getByLabelText("回答：放到哪里？"), { target: { value: "桌面" } });
    fireEvent.click(screen.getByRole("button", { name: "猫" }));
    fireEvent.click(screen.getByRole("button", { name: "狗" }));
    fireEvent.change(screen.getByLabelText("回答：哪些？"), { target: { value: "兔子" } });
    expect(screen.getByRole("button", { name: "照片" }).getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(screen.getByRole("button", { name: "回答" }));
    expect(onAnswer).toHaveBeenCalledWith({ q1: "桌面", q2: JSON.stringify(["猫", "狗", "兔子"]) });
  });

  it("says what a write puts there that the card does not show, and asks the member to know it (#172)", () => {
    const onDecide = vi.fn(() => Promise.resolve());
    const approval: Approval = {
      ...base,
      kind: "change",
      status: "awaiting",
      change: {
        id: "c1",
        summary: "写报告",
        status: "awaiting",
        operations: [
          {
            op: "write",
            path: "/nas/共享空间/Agent空间/alice/报告.md",
            exists: true,
            before: "旧的开头",
            after: "新的开头",
            size: 2 * 1024 * 1024,
            beforeSize: 1024,
            partial: true,
          },
          { op: "write", path: "/nas/个人空间/照片.jpg", exists: false, size: 4096, binary: true },
        ],
      },
    };
    render(<ApprovalCard approval={approval} onDecide={onDecide} />);
    expect(screen.getByText("1.0 KiB → 2.0 MiB")).toBeTruthy();
    expect(screen.getByText("新内容只显示了开头，还有 1.9 MiB 没有显示")).toBeTruthy();
    expect(screen.getByText("新内容不是文本，这里无法显示")).toBeTruthy();
    const confirm = screen.getByRole("button", { name: "确认更改" }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.click(screen.getByRole("checkbox", { name: "有文件没有完整显示，我知道确认后会写入全部内容" }));
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);
    expect(onDecide).toHaveBeenCalledWith(true);
  });

  it("confirms a change shown whole without asking more", () => {
    const approval: Approval = {
      ...base,
      kind: "change",
      status: "awaiting",
      change: {
        id: "c2",
        summary: "计划加一项",
        status: "awaiting",
        operations: [
          {
            op: "write",
            path: "/nas/个人空间/计划.md",
            exists: true,
            before: "a",
            after: "a\nb",
            size: 3,
            beforeSize: 1,
          },
        ],
      },
    };
    render(<ApprovalCard approval={approval} onDecide={vi.fn(() => Promise.resolve())} />);
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect((screen.getByRole("button", { name: "确认更改" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("explains an old binary file instead of claiming its beginning was displayed", () => {
    const approval: Approval = {
      ...base,
      kind: "change",
      status: "awaiting",
      change: {
        id: "old-binary",
        summary: "替换照片",
        status: "awaiting",
        operations: [
          {
            op: "write",
            path: "/nas/个人空间/照片.jpg",
            exists: true,
            beforeSize: 65540,
            beforeBinary: true,
            after: "replacement text",
            size: 16,
          },
        ],
      },
    };
    render(<ApprovalCard approval={approval} onDecide={vi.fn(() => Promise.resolve())} />);
    expect(screen.getByText("原文件不是文本，这里无法显示")).toBeTruthy();
    expect(screen.queryByText("原文件只显示了开头")).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  it("uses the server's hidden byte count when a multi-byte character crosses the preview limit", () => {
    const approval: Approval = {
      ...base,
      kind: "change",
      status: "awaiting",
      change: {
        id: "utf8-boundary",
        summary: "写入笔记",
        status: "awaiting",
        operations: [
          {
            op: "write",
            path: "/nas/个人空间/笔记.md",
            exists: false,
            after: "shown prefix",
            size: 65538,
            partial: true,
            hiddenSize: 3,
          },
        ],
      },
    };
    render(<ApprovalCard approval={approval} onDecide={vi.fn(() => Promise.resolve())} />);
    expect(screen.getByText("新内容只显示了开头，还有 3 B 没有显示")).toBeTruthy();
    const confirm = screen.getByRole("button", { name: "确认更改" }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.click(screen.getByRole("checkbox"));
    expect(confirm.disabled).toBe(false);
    fireEvent.click(screen.getByRole("checkbox"));
    expect(confirm.disabled).toBe(true);
  });

  it("shows the cloak's letters whole and decides them only while they await the member", () => {
    const onDecide = vi.fn(() => Promise.resolve());
    const letter = "To Acxiom LLC:\n\nI am a resident of Texas.\n\nName: Ben Sample\nReply to: ben@mail.test";
    const approval: Approval = {
      ...base,
      kind: "cloak",
      status: "awaiting",
      cloak: {
        id: "c10a4001",
        status: "awaiting",
        tool: "cloak_send_letters",
        title: "从 ben@mail.test 发 1 封删除信：Ben Sample",
        items: [{ label: "Acxiom LLC <askprivacy@acxiom.com>", text: letter }],
        notes: ["信里只告诉经纪商：姓名、回信地址，引用州法时还有所在州。"],
      },
    };
    const { rerender } = render(<CloakCard approval={approval} onDecide={onDecide} />);
    expect(screen.getByText("从 ben@mail.test 发 1 封删除信：Ben Sample")).toBeTruthy();
    expect(screen.getByRole("region", { name: "Acxiom LLC <askprivacy@acxiom.com>" }).textContent).toContain(
      "Name: Ben Sample",
    );
    expect(screen.getByText(/引用州法时还有所在州/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "确认" }));
    expect(onDecide).toHaveBeenCalledWith(true);

    rerender(
      <CloakCard
        approval={{
          ...approval,
          status: "applied",
          cloak: { ...approval.cloak!, status: "applied", result: "已发出 1 封：Acxiom LLC。" },
        }}
        onDecide={onDecide}
      />,
    );
    expect(screen.getByRole("status").textContent).toBe("已发出 1 封：Acxiom LLC。");
    expect((screen.getByRole("button", { name: "拒绝" }) as HTMLButtonElement).disabled).toBe(true);
  });
});
