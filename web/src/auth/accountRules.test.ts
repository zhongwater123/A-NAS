import { describe, expect, it } from "vitest";

import { APIError } from "../api/client";
import {
  accountErrorText,
  keepCanonicalUsername,
  nicknameProblem,
  passwordProblem,
  usernameProblem,
} from "./accountRules";

describe("account rules", () => {
  it("take the names the NAS takes", () => {
    for (const name of ["alice", " Carol ", "bob_2", "anas", "applepie", "a".repeat(32)]) {
      expect(usernameProblem(name), name).toBeUndefined();
    }
    for (const name of ["ab", "2bob", "-bob", "小明", "zhang san", "machine$", "a".repeat(33)]) {
      expect(usernameProblem(name), name).toMatch(/3–32 位/);
    }
    for (const name of ["Shared", "homes", "global", "printers", "a-nas", "a-nas-photos", "app-memos"]) {
      expect(usernameProblem(name), name).toMatch(/留给系统/);
    }
  });

  it("keep an account name as the NAS stores it while it is typed", () => {
    const input = document.createElement("input");
    const typed = (value: string, caret = value.length) => {
      input.value = value;
      input.setSelectionRange(caret, caret);
      keepCanonicalUsername({ currentTarget: input } as Parameters<typeof keepCanonicalUsername>[0]);
      return [input.value, input.selectionStart];
    };
    expect(typed(" Owner ")).toEqual(["owner", 5]);
    // A letter typed in the middle keeps the caret after it.
    expect(typed("alIce", 3)).toEqual(["alice", 3]);
    expect(typed("al ice", 3)).toEqual(["alice", 2]);
    expect(typed("bob_2")).toEqual(["bob_2", 5]);
  });

  it("count password characters as the NAS does", () => {
    for (const password of [
      "twelve chars",
      "  spaces count too  ",
      "十二个汉字也可以作为一个密码",
      "x".repeat(64),
      "😀".repeat(12),
    ]) {
      expect(passwordProblem(password), password).toBeUndefined();
    }
    expect(passwordProblem("eleven char")).toMatch(/至少/);
    expect(passwordProblem("😀".repeat(6))).toMatch(/至少/);
    expect(passwordProblem("x".repeat(65))).toMatch(/最多/);
    expect(passwordProblem("😀".repeat(64))).toMatch(/最多/);
    for (const password of ["short\nshort\nthen any text", "short\u0000then any text", "tab\tseparated text"]) {
      expect(passwordProblem(password), JSON.stringify(password)).toMatch(/控制字符/);
    }
  });

  it("check nicknames as the NAS does", () => {
    for (const nickname of [
      "小爱",
      "  Mom  ",
      "老 爸",
      "👩\u200d💻 程序员",
      "一".repeat(24),
      `${"一".repeat(24)}   `,
    ]) {
      expect(nicknameProblem(nickname), nickname).toBeUndefined();
    }
    expect(nicknameProblem("一".repeat(25))).toMatch(/最多 24/);
    for (const nickname of ["line\nbreak", "tab\there", "evil\u202ename", "zero\u200bwidth"]) {
      expect(nicknameProblem(nickname), JSON.stringify(nickname)).toMatch(/不可见/);
    }
    expect(accountErrorText(new APIError(409, "nickname_unavailable", "x"))).toMatch(/换一个/);
    expect(accountErrorText(new APIError(415, "unsupported_image", "x"))).toMatch(/JPEG/);
  });

  it("word the NAS's account errors", () => {
    expect(accountErrorText(new APIError(422, "invalid_username", "invalid username"))).toMatch(/3–32 位/);
    expect(accountErrorText(new APIError(409, "username_unavailable", "username is unavailable"))).toMatch(/换一个/);
    expect(accountErrorText(new APIError(422, "invalid_password", "invalid password"))).toMatch(/12–64/);
    expect(accountErrorText(new APIError(401, "invalid_credentials", "username or password is invalid"))).toBe(
      "账号或密码不正确",
    );
    expect(accountErrorText(new APIError(429, "too_many_attempts", "too many failed sign-ins"))).toBe(
      "登录失败次数过多，请稍后再试",
    );
    expect(accountErrorText(new APIError(409, "conflict", "x"))).toBeUndefined();
    expect(accountErrorText(new Error("other"))).toBeUndefined();
  });
});
