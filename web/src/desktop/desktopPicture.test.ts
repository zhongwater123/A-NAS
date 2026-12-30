import { describe, expect, it } from "vitest";

import { blankSecret, PICTURE_BLANK } from "./desktopPicture";

describe("blankSecret", () => {
  it("draws a marked element as a grey block without its words", () => {
    const token = document.createElement("textarea");
    token.setAttribute(PICTURE_BLANK, "");
    token.value = "secret-device-token";
    token.textContent = "secret-device-token";
    token.style.width = "320px";
    blankSecret(token);
    expect(token.value).toBe("");
    expect(token.textContent).toBe("");
    expect(token.style.getPropertyValue("color")).toBe("transparent");
    expect(token.style.getPropertyValue("background")).not.toBe("");
    // Its size stays, so the picture around it does not shift.
    expect(token.style.width).toBe("320px");
  });

  it("empties a marked block of its children", () => {
    const box = document.createElement("div");
    box.setAttribute(PICTURE_BLANK, "");
    box.append(document.createElement("span"), "secret");
    blankSecret(box);
    expect(box.childNodes).toHaveLength(0);
  });

  it("leaves everything else as it is", () => {
    const field = document.createElement("textarea");
    field.value = "shown";
    blankSecret(field);
    blankSecret(document.createTextNode("shown"));
    expect(field.value).toBe("shown");
    expect(field.style.getPropertyValue("color")).toBe("");
  });
});
