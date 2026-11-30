// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import { isWebsiteUrl } from "../../main/policy.js";
import { NOT_PUBLIC, SUPPORT_EMAIL, SUPPORT_MAIL_HREF, SupportMailText } from "./SupportMail.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function render(text: string): HTMLElement {
  const host = document.createElement("div");
  act(() => createRoot(host).render(<SupportMailText text={text} />));
  return host;
}

describe("SupportMailText", () => {
  it("opens an address the main process allows", () => {
    expect(isWebsiteUrl(SUPPORT_MAIL_HREF)).toBe(true);
  });

  it("makes the address in a text a mail link and keeps the rest as plain text", () => {
    const host = render(`Send it to ${SUPPORT_EMAIL} now. ${NOT_PUBLIC}`);
    const links = [...host.querySelectorAll("a")];
    expect(links.map((a) => a.getAttribute("href"))).toEqual([SUPPORT_MAIL_HREF]);
    expect(links[0]?.getAttribute("rel")).toBe("noreferrer noopener");
    expect(host.textContent).toBe(`Send it to ${SUPPORT_EMAIL} ↗ now. ${NOT_PUBLIC}`);
  });

  it("shows markup in a text as text", () => {
    const host = render(`<b>${SUPPORT_EMAIL}</b>`);
    expect(host.querySelector("b")).toBeNull();
    expect(host.textContent).toBe(`<b>${SUPPORT_EMAIL} ↗</b>`);
  });

  it("leaves a text without the address alone", () => {
    const host = render("No address here.");
    expect(host.querySelector("a")).toBeNull();
    expect(host.textContent).toBe("No address here.");
  });
});
