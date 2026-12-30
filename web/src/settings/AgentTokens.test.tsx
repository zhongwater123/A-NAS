import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it } from "vitest";

import { setSession } from "../api/client";
import type { AgentToken } from "../api.generated";
import { session } from "../test/fixtures";
import { agentTokenHandlers } from "../test/handlers/workspace";
import { server } from "../test/server";
import { agentTokenClient } from "../workspace/agentTokens";
import { AgentTokens } from "./AgentTokens";

const token = (id: string, name: string, lastUsedAt?: string): AgentToken => ({
  id,
  name,
  kind: "claude-code",
  scope: "workspace",
  createdAt: "2026-11-20T08:00:00Z",
  lastUsedAt,
});

const account = session();
beforeEach(() => {
  setSession(account);
  agentTokenClient.clear();
});
afterEach(() => setSession());

it("lists the agents of the account and cuts them off, until there are none", async () => {
  const store = { tokens: [token("tok_1", "办公电脑", new Date().toISOString()), token("tok_2", "笔记本")] };
  server.use(...agentTokenHandlers(store));
  const { container } = render(<AgentTokens account={account.user.id} />);
  expect(await screen.findByText("Claude Code · 刚刚使用")).toBeVisible();
  expect(screen.getByText("Claude Code · 还没用过")).toBeVisible();
  const revoke = async (name: string) => {
    await userEvent.click(screen.getAllByRole("button", { name: "撤销" })[0]);
    const dialog = await screen.findByRole("dialog", { name: `撤销“${name}”？` });
    await userEvent.click(within(dialog).getByRole("button", { name: "撤销" }));
    await waitFor(() => expect(screen.queryByText(name)).toBeNull());
  };
  await revoke("办公电脑");
  expect(store.tokens.map((item) => item.id)).toEqual(["tok_2"]);
  await revoke("笔记本");
  await waitFor(() => expect(container).toBeEmptyDOMElement());
});
