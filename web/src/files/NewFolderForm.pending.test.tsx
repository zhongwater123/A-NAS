import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it } from "vitest";

import { deferred } from "../test/deferred";
import { NewFolderForm } from "./NewFolderForm";

it.each([false, true])("keeps the submitted folder name fixed until its result (%s)", async (fails) => {
  const held = deferred();
  const submitted: string[] = [];
  let completed = false;
  render(
    <NewFolderForm
      busy={false}
      onKeyDown={() => undefined}
      onCancel={() => undefined}
      onCreate={async (name) => {
        submitted.push(name);
        await held.promise;
        completed = true;
        if (fails) throw new Error("创建失败");
      }}
    />,
  );
  const user = userEvent.setup();
  const input = screen.getByRole("textbox", { name: "新文件夹名称" });
  try {
    await user.type(input, "旅行{Enter}");
    await waitFor(() => expect(submitted).toEqual(["旅行"]));
    await user.type(input, "计划");
    expect(input).toHaveValue("旅行");
    expect(input).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(submitted).toEqual(["旅行"]);
  } finally {
    held.resolve();
  }
  await waitFor(() => expect(completed).toBe(true));
  if (fails) expect(await screen.findByRole("alert")).toHaveTextContent("请求失败，请稍后重试");
  await user.type(input, "计划");
  expect(input).toHaveValue("旅行计划");
  expect(screen.queryByRole("alert")).toBeNull();
  expect(submitted).toEqual(["旅行"]);
});

it("keeps an unsubmitted name editable when another activity blocks creation", async () => {
  const submitted: string[] = [];
  render(
    <NewFolderForm
      busy
      onKeyDown={() => undefined}
      onCancel={() => undefined}
      onCreate={async (name) => {
        submitted.push(name);
      }}
    />,
  );
  const input = screen.getByRole("textbox", { name: "新文件夹名称" });
  await userEvent.setup().type(input, "旅行{Enter}");
  expect(input).toHaveValue("旅行");
  expect(submitted).toEqual([]);
});
