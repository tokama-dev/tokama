import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PACKAGE_REGISTRY_HOSTS } from "@tokama/core";
import { describe, expect, it } from "vitest";
import { TELEMETRY_URLS } from "../../main/event-batches.js";
import { SEND_INTERVAL_MS } from "../../main/sharing-send.js";
import { CHECK_EVERY_MS, FIRST_CHECK_MS } from "../../main/update/schedule.js";
import { CHROME } from "../privacy/words.js";
import { DIAGNOSTICS_HOST, FULL_LIST, GROUPS, NEVER_SENT, PLAN_REQUEST_EVERY_MS, REGISTRY_HOSTS, SHARING_SEND_EVERY_MS, span, UPDATE_EVERY_MS, UPDATE_FEED_HOST, UPDATE_FIRST_CHECK_MS } from "./privacyFacts.js";

// The facts on the Privacy page are repeated in the window, which cannot import the code that does
// the sending. Each one is held equal to that code here, so a change of the code fails this file.
const desktop = join(import.meta.dirname, "..", "..", "..");
const read = (...path: string[]) => readFileSync(join(desktop, ...path), "utf8");

describe("the facts equal the code", () => {
  it("names the host the packaged app posts to, for events and for forget", () => {
    expect(TELEMETRY_URLS.events.host).toBe(DIAGNOSTICS_HOST);
    expect(TELEMETRY_URLS.forget.host).toBe(DIAGNOSTICS_HOST);
    expect(TELEMETRY_URLS.events.protocol).toBe("https:");
  });

  it("names the host of the update feed on both systems, in the build config and in the packaging script", () => {
    expect(read("electron-builder.yml")).toContain(`url: https://${UPDATE_FEED_HOST}/mac/`);
    expect(read("scripts", "package.ts")).toContain(`https://${UPDATE_FEED_HOST}/\${platform}/`);
  });

  it("holds the update schedule", () => {
    expect(UPDATE_FIRST_CHECK_MS).toBe(FIRST_CHECK_MS);
    expect(UPDATE_EVERY_MS).toBe(CHECK_EVERY_MS);
  });

  it("holds the sharing interval", () => {
    expect(SHARING_SEND_EVERY_MS).toBe(SEND_INTERVAL_MS);
  });

  it("holds the plan request interval of the engine", () => {
    const usage = readFileSync(join(desktop, "..", "engine", "src", "usage.ts"), "utf8");
    expect(/^const REQUEST_EVERY_MS = (.+);$/m.exec(usage)?.[1]).toBe("5 * 60_000");
    expect(PLAN_REQUEST_EVERY_MS).toBe(5 * 60_000);
  });

  it("lists exactly the package registries a command may reach", () => {
    expect([...REGISTRY_HOSTS]).toEqual([...PACKAGE_REGISTRY_HOSTS]);
  });

  it("opens the privacy notice on the website's own address", () => {
    expect(CHROME.privacyHref).toBe("https://tokama.dev/privacy/");
  });
});

describe("the words follow the numbers", () => {
  const text = (id: string) => GROUPS.flatMap((group) => group.rows).find((row) => row.id === id)!.when;

  it("writes spans of time", () => {
    expect(span(30_000)).toBe("30 seconds");
    expect(span(60_000)).toBe("1 minute");
    expect(span(5 * 60_000)).toBe("5 minutes");
    expect(span(6 * 60 * 60_000)).toBe("6 hours");
  });

  it("says the schedule of each row that runs by itself", () => {
    expect(text("updates")).toContain("30 seconds after start, then every 6 hours");
    expect(text("diagnostics")).toContain("about every 30 minutes");
    expect(text("plan_limits")).toContain("at most every 5 minutes");
  });
});

describe("the rows", () => {
  const rows = GROUPS.flatMap((group) => group.rows);

  it("come in four groups, always in this order", () => {
    expect(GROUPS.map((group) => group.id)).toEqual(["tokama", "ai_tool", "git_host", "commands"]);
  });

  it("have unique ids, a name, a time, a destination and what is sent", () => {
    expect(new Set(rows.map((row) => row.id)).size).toBe(rows.length);
    for (const row of rows) {
      expect(row.name, row.id).not.toBe("");
      expect(row.when, row.id).toMatch(/^(By itself|Only|When)/);
      expect(row.goes.length, row.id).toBeGreaterThan(0);
      expect(row.sent, row.id).not.toBe("");
    }
  });

  it("say the rows that run by themselves, and only those, with \"By itself\"", () => {
    const byItself = rows.filter((row) => row.when.startsWith("By itself")).map((row) => row.id);
    expect(byItself).toEqual(["updates", "diagnostics", "plan_limits", "login_ai", "login_git"]);
  });

  it("name no operating system alone and no \"on a Mac\" in any text", () => {
    const all = [...rows.flatMap((row) => [row.name, row.when, row.sent, row.goesNote ?? "", ...row.goes.map((part) => ("text" in part ? part.text : ""))]), ...NEVER_SENT, ...FULL_LIST.sent, ...FULL_LIST.keptOut].join("\n");
    expect(all).not.toMatch(/\bon (a|your) Mac\b|this Mac\b|this machine\b/);
  });

  it("use the word workflow where they speak of the work a workflow describes", () => {
    expect(rows.find((row) => row.id === "agent_calls")!.when).toContain("workflow");
  });
});
