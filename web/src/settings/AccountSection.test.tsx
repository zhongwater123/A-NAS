import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import type { FileEntry, Space } from "../api.generated";
import { session } from "../test/fixtures";
import { accountHandlers, alice } from "../test/handlers/users";
import { stubPictures } from "../test/pictures";
import { apiError, http, pathOf, server } from "../test/server";
import { currentSection, openSettings, press, sections, serveSettings } from "../test/settingsWindow";

// The cropper needs layout jsdom lacks; this one reports a fixed square.
vi.mock("react-easy-crop", async () => {
  const { useEffect, useEffectEvent } = await import("react");
  type Props = { image: string; onCropComplete: (area: unknown, pixels: unknown) => void };
  return {
    default: function MockCropper({ image, onCropComplete }: Props) {
      const complete = useEffectEvent(onCropComplete);
      useEffect(() => {
        complete({ x: 10, y: 0, width: 80, height: 100 }, { x: 40, y: 0, width: 320, height: 320 });
      }, [image]);
      return <div data-testid="cropper" data-image={image} />;
    },
  };
});

const signedIn = session(alice);

afterEach(() => {
  setSession();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function open(as = signedIn) {
  const account = accountHandlers(alice);
  serveSettings();
  server.use(...account.handlers);
  return { sent: account.sent, settings: openSettings("account", as) };
}
const form = (name: string) => within(screen.getByRole("form", { name }));
async function fill(label: string, text: string) {
  const field = screen.getByLabelText(label);
  await userEvent.clear(field);
  await userEvent.type(field, text);
}
// The navigation shows the account as Settings has it.
const myAccount = () => sections().getByRole("button", { name: "我的账号" });

it("changes the password", async () => {
  const { sent } = open();
  await press(/^密码/);
  const password = screen.getByRole("form", { name: "修改密码" });
  // A browser that saved the sign-in updates the entry of the account named
  // here. The hidden account field has no role or name to find it by.
  expect(password.querySelector("input[autocomplete=username]")).toHaveValue("alice");
  expect(password).not.toHaveAttribute("autocomplete");
  await fill("当前密码", "alice old password");
  await fill("新密码", "alice new password");
  await fill("确认新密码", "alice another password");
  await press("保存新密码");
  expect(form("修改密码").getByText("两次输入的新密码不一致")).toBeVisible();
  expect(sent.passwords).toEqual([]);
  await fill("确认新密码", "alice new password");
  await press("保存新密码");
  expect(await screen.findByText("密码已更新，SMB 凭据已同步。")).toBeVisible();
  expect(screen.queryByRole("form", { name: "修改密码" })).toBeNull();
  expect(sent.passwords).toEqual([{ currentPassword: "alice old password", newPassword: "alice new password" }]);
});

it("keeps the form when the current password is wrong", async () => {
  open();
  server.use(
    http.post("/api/v1/session/password", ({ response }) => response(403).json(apiError("reauthentication_failed"))),
  );
  await press(/^密码/);
  await fill("当前密码", "not my password");
  await fill("新密码", "alice new password");
  await fill("确认新密码", "alice new password");
  await press("保存新密码");
  expect(await form("修改密码").findByText("密码不正确")).toBeVisible();
  expect(screen.queryByText(/密码已更新/)).toBeNull();
});

it("sets a nickname that Settings shows instead of the account name", async () => {
  const { sent } = open();
  const nickname = () => screen.getByRole("button", { name: /^昵称/ });
  expect(nickname()).toHaveTextContent("昵称未设置");
  await press(/^昵称/);
  await fill("昵称", "一二三四五六七八九十一二三四五六七八九十一二三四五");
  await press("保存昵称");
  expect(form("修改昵称").getByText("昵称最多 24 个字符")).toBeVisible();
  await fill("昵称", "owner");
  await press("保存昵称");
  expect(await form("修改昵称").findByText("这个名字已经是其他人的账号名或昵称，请换一个")).toBeVisible();
  await fill("昵称", " 小爱 ");
  await press("保存昵称");
  expect(await screen.findByText("昵称已改为“小爱”。")).toBeVisible();
  expect(sent.profiles).toEqual([{ nickname: "owner" }, { nickname: "小爱" }]);
  expect(nickname()).toHaveTextContent("昵称小爱");
  expect(myAccount()).toHaveTextContent("小爱");
});

it("crops a picture from this computer into the avatar, and removes it again", async () => {
  const pictures = stubPictures({ width: 400, height: 320 });
  const { sent } = open();
  await press("更换头像");
  const notes = new File(["text"], "notes.txt", { type: "text/plain" });
  fireEvent.drop(screen.getByText("把照片拖到这里"), { dataTransfer: { files: [notes] } });
  expect(screen.getByText("请选择图片文件。")).toBeVisible();
  await userEvent.upload(screen.getByLabelText("从本机选择图片"), pictures.file("me.png"));
  expect(await screen.findByTestId("cropper")).toHaveAttribute("data-image", "blob:me.png");
  await press("保存头像");
  expect(await screen.findByText("头像已更新。")).toBeVisible();
  expect(screen.queryByRole("dialog")).toBeNull();
  // The page sends the chosen square at no more than 512 px.
  expect(pictures.draw).toHaveBeenCalledWith(expect.anything(), 40, 0, 320, 320, 0, 0, 320, 320);
  expect(sent.avatars).toEqual([{ type: "image/jpeg", csrf: signedIn.csrfToken, bytes: "jpeg" }]);
  expect(myAccount().querySelector("img")).toHaveAttribute(
    "src",
    "/api/v1/users/user%3Aalice/avatar?v=0123456789abcdef",
  );
  await press("移除头像");
  expect(await screen.findByText("已移除头像，现在显示文字头像。")).toBeVisible();
  expect(sent.avatarRemovals).toBe(1);
  expect(myAccount().querySelector("img")).toBeNull();
});

it("picks the avatar from a picture on the NAS, but not from a space being viewed", async () => {
  stubPictures();
  const createdAt = "2026-10-07T10:00:00Z";
  const viewing = { grantId: "grant:1", expiresAt: "2026-10-08T10:00:00Z" };
  const spaces: Space[] = [
    { id: "space:alice", kind: "private", name: "alice", ownerUserId: "user:alice", createdAt },
    { id: "space:shared", kind: "shared", name: "Shared", createdAt },
    { id: "space:bob", kind: "private", name: "bob", ownerUserId: "user:bob", createdAt, viewing },
  ];
  const entry = (id: string, name: string, kind: FileEntry["kind"] = "file"): FileEntry => ({
    id,
    spaceId: "space:alice",
    name,
    kind,
    sizeBytes: 2048,
    modifiedAt: createdAt,
  });
  const items = [
    entry("file:trip", "海边.jpg"),
    entry("file:notes", "notes.txt"),
    entry("dir:2026", "2026", "directory"),
  ];
  open();
  server.use(
    http.get("/api/v1/spaces", ({ response }) => response(200).json({ items: spaces })),
    http.get("/api/v1/spaces/{spaceId}/entries", ({ params, response }) =>
      response(200).json({ items: items.filter((item) => item.spaceId === params.spaceId) }),
    ),
  );
  await press("更换头像");
  await press("NAS 文件", "tab");
  const offered = within(await screen.findByRole("group", { name: "空间" })).getAllByRole("button");
  expect(offered.map((space) => space.textContent)).toEqual(["个人空间", "共享空间"]);
  expect(await screen.findByRole("button", { name: "2026" })).toBeVisible();
  expect(screen.queryByText("notes.txt")).toBeNull();
  await press("选择 海边.jpg");
  expect(await screen.findByTestId("cropper")).toHaveAttribute(
    "data-image",
    "/api/v1/files/file%3Atrip/content?disposition=inline",
  );
  await press("重新选择图片");
  expect(screen.getByRole("tab", { name: "NAS 文件" })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("keeps showing a member who reset their password", () => {
  open(session(alice, { credentialReset: { actorUsername: "owner", at: "2026-10-14T09:10:00Z" } }));
  expect(screen.getByText("管理员重置过密码")).toBeVisible();
  expect(screen.getByText(/^owner 于 .* 重置了这个账号的密码。/)).toBeVisible();
});

it("leads to the account's sign-in records", async () => {
  open();
  const asked: string[] = [];
  server.use(
    http.get("/api/v1/activity", ({ request, response }) => {
      asked.push(pathOf(request));
      return response(200).json({ items: [], scope: "self" });
    }),
  );
  await press("登录记录");
  expect(currentSection()).toHaveTextContent("日志");
  expect(screen.getByRole("heading", { name: "我的活动" })).toBeVisible();
  expect(screen.getByRole("radio", { name: "登录" })).toBeChecked();
  await waitFor(() => expect(asked).toEqual([expect.stringContaining("category=session")]));
});

it("signs out", async () => {
  const onLogout = vi.fn();
  open().settings.show({ onLogout });
  await press("退出登录");
  expect(onLogout).toHaveBeenCalledTimes(1);
});
