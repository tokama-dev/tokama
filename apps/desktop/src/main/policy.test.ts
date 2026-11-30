import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { backgroundModeEnabled, DOCS_URL, devServerUrl, e2eEnabled, guardedHandler, isAppUrl, isDevToolsUrl, isWebsiteUrl, MACOS_NOTIFICATION_SETTINGS_URL, notificationSettingsUrl, secureWebPreferences, sampleEngineEnabled, telemetryEnabled, telemetryUrls, websiteHref } from "./policy.js";

describe("secureWebPreferences", () => {
  it("isolates and sandboxes the renderer, with no Node", () => {
    expect(secureWebPreferences("/app/preload/index.cjs")).toMatchObject({
      preload: "/app/preload/index.cjs",
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
    });
  });
});

describe("telemetryUrls", () => {
  const fixed = { events: new URL("https://api.tokama.dev/v2/events"), forget: new URL("https://api.tokama.dev/v2/forget") };

  it("is the fixed addresses in a packaged app, which never reads the variable", () => {
    expect(telemetryUrls("http://127.0.0.1:4321", true, fixed)).toBe(fixed);
    expect(telemetryUrls(undefined, true, fixed)).toBe(fixed);
  });

  it("is nowhere in a development build, unless a loopback test server is named: then its two paths", () => {
    expect(telemetryUrls(undefined, false, fixed)).toBeUndefined();
    expect(telemetryUrls("http://127.0.0.1:4321", false, fixed)?.events.href).toBe("http://127.0.0.1:4321/v2/events");
    expect(telemetryUrls("http://localhost:4321/anything", false, fixed)?.forget.href).toBe("http://localhost:4321/v2/forget");
    expect(telemetryUrls("http://[::1]:4321", false, fixed)?.events.href).toBe("http://[::1]:4321/v2/events");
  });

  it.each(["https://api.tokama.dev", "https://evil.example/x", "not a url", "ftp://127.0.0.1/", "http://user:pw@127.0.0.1:4321", "http://127.0.0.1.evil.example"])("never takes %s from the variable", (value) => {
    expect(telemetryUrls(value, false, fixed)).toBeUndefined();
  });
});

describe("telemetryEnabled", () => {
  it("is off only for TOKAMA_TELEMETRY=0", () => {
    expect(telemetryEnabled("0")).toBe(false);
    for (const value of [undefined, "", "1", "false", "off"]) expect(telemetryEnabled(value)).toBe(true);
  });
});

describe("devServerUrl", () => {
  it("accepts an http loopback URL in an unpackaged app only", () => {
    expect(devServerUrl("http://localhost:5173/", false)?.host).toBe("localhost:5173");
    expect(devServerUrl("http://127.0.0.1:5173/", false)?.host).toBe("127.0.0.1:5173");
    expect(devServerUrl("http://localhost:5173/", true)).toBeUndefined();
    expect(devServerUrl(undefined, false)).toBeUndefined();
  });

  it("refuses remote hosts, other schemes and garbage", () => {
    for (const value of ["http://example.com/", "https://localhost:5173/", "file:///tmp/index.html", "not a url"]) {
      expect(devServerUrl(value, false), value).toBeUndefined();
    }
  });
});

describe("isAppUrl", () => {
  const rendererDir = "/app/dist/renderer";
  const file = (path: string) => pathToFileURL(path).href;

  it("allows built renderer files only, without a dev server", () => {
    expect(isAppUrl(file("/app/dist/renderer/index.html"), rendererDir, undefined)).toBe(true);
    expect(isAppUrl(file("/app/dist/renderer/assets/mark.svg"), rendererDir, undefined)).toBe(true);
    expect(isAppUrl(file("/app/dist/main/index.js"), rendererDir, undefined)).toBe(false);
    expect(isAppUrl(`${file(rendererDir)}/../../secret`, rendererDir, undefined)).toBe(false);
    expect(isAppUrl(file("/etc/passwd"), rendererDir, undefined)).toBe(false);
  });

  it("refuses remote content", () => {
    for (const url of ["https://example.com/x.js", "http://localhost:5173/", "data:text/html,hi", "javascript:alert(1)", "nope"]) {
      expect(isAppUrl(url, rendererDir, undefined), url).toBe(false);
    }
  });

  it("allows only the dev server (http and ws) when there is one", () => {
    const dev = new URL("http://localhost:5173/");
    expect(isAppUrl("http://localhost:5173/src/main.tsx", rendererDir, dev)).toBe(true);
    expect(isAppUrl("ws://localhost:5173/?token=x", rendererDir, dev)).toBe(true);
    expect(isAppUrl("http://localhost:5174/", rendererDir, dev)).toBe(false);
    expect(isAppUrl("https://example.com/", rendererDir, dev)).toBe(false);
    expect(isAppUrl(file("/app/dist/renderer/index.html"), rendererDir, dev)).toBe(false);
  });

  it("does not count DevTools pages as app pages", () => {
    const devtools = "devtools://devtools/bundled/devtools_app.html";
    expect(isAppUrl(devtools, rendererDir, undefined)).toBe(false);
    expect(isAppUrl(devtools, rendererDir, new URL("http://localhost:5173/"))).toBe(false);
    expect(isDevToolsUrl(devtools)).toBe(true);
    expect(isDevToolsUrl("https://example.com/devtools:")).toBe(false);
  });

  it("returns false for a file URL with a host instead of throwing", () => {
    expect(isAppUrl("file://server/app/dist/renderer/index.html", rendererDir, undefined)).toBe(false);
  });
});

describe("guardedHandler", () => {
  const isAppPage = (url: string) => isAppUrl(url, "/app/dist/renderer", undefined);
  const handler = guardedHandler(isAppPage, () => "state");

  it("answers the app's own page", () => {
    expect(handler({ senderFrame: { url: "file:///app/dist/renderer/index.html" } })).toBe("state");
  });

  it.each([
    ["a DevTools frame", { senderFrame: { url: "devtools://devtools/bundled/devtools_app.html" } }],
    ["a remote frame", { senderFrame: { url: "https://example.com/" } }],
    ["a destroyed frame", { senderFrame: null }],
    ["no frame", {}],
  ])("refuses %s", (_what, event) => {
    expect(() => handler(event)).toThrow("refused: not an app page");
  });
});

describe("renderer Content-Security-Policy", () => {
  const html = readFileSync(join(import.meta.dirname, "..", "renderer", "index.html"), "utf8");
  const csp = /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/.exec(html)?.[1] ?? "";
  const directives = new Map(
    csp
      .split(";")
      .map((part) => part.trim().split(/\s+/))
      .map(([name = "", ...values]) => [name, values]),
  );

  it("denies by default and allows only the app's own files", () => {
    expect(directives.get("default-src")).toEqual(["'none'"]);
    for (const name of ["script-src", "style-src", "img-src", "font-src", "connect-src"]) {
      expect(directives.get(name), name).toEqual(["'self'"]);
    }
    expect(directives.get("object-src")).toEqual(["'none'"]);
    expect(directives.get("base-uri")).toEqual(["'none'"]);
  });

  it("allows no inline code, eval or remote hosts", () => {
    expect(csp).not.toMatch(/unsafe-|https?:|data:|blob:|\*/);
  });
});

describe("guardedHandler arguments", () => {
  it("passes the renderer's arguments, without the event, to an app page's handler", () => {
    const fn = vi.fn((...args: unknown[]) => args.length);
    const handler = guardedHandler(() => true, fn);
    expect(handler({ senderFrame: { url: "x" } }, { type: "setup" }, 2)).toBe(2);
    expect(fn).toHaveBeenCalledWith({ type: "setup" }, 2);
  });

  it("never calls the handler for a refused frame", () => {
    const fn = vi.fn();
    expect(() => guardedHandler(() => false, fn)({ senderFrame: null }, { type: "setup" })).toThrow("refused");
    expect(fn).not.toHaveBeenCalled();
  });
});

describe("sampleEngineEnabled", () => {
  it.each([
    ["1", false, true],
    ["1", true, false],
    [undefined, false, false],
    ["true", false, false],
    ["0", false, false],
  ] as const)("TOKAMA_SAMPLE=%s, packaged %s: %s", (value, isPackaged, expected) => {
    expect(sampleEngineEnabled(value, isPackaged)).toBe(expected);
  });
});

describe("notificationSettingsUrl", () => {
  it("is the Notifications pane of System Settings on macOS and nothing elsewhere", () => {
    expect(notificationSettingsUrl("darwin")).toBe("x-apple.systempreferences:com.apple.preference.notifications");
    expect(notificationSettingsUrl("linux")).toBeUndefined();
    expect(notificationSettingsUrl("win32")).toBeUndefined();
  });

  it("is not a website address, so a website check never lets it through", () => {
    expect(isWebsiteUrl(MACOS_NOTIFICATION_SETTINGS_URL)).toBe(false);
  });
});

describe("isWebsiteUrl", () => {
  it.each(["https://tokama.dev", "https://tokama.dev/", "HTTPS://TOKAMA.DEV/", "https://tokama.dev/docs/", "https://tokama.dev/docs/install-claude-code", "https://tokama.dev/docs/install-codex-cli", "https://tokama.dev/docs/install-git", "https://tokama.dev/docs/linux-sandbox", "https://tokama.dev/privacy/"])("accepts %s", (url) => {
    expect(isWebsiteUrl(url)).toBe(true);
  });

  it.each([
    "http://tokama.dev/docs/linux-sandbox",
    "https://tokama.dev/docs/linux-sandbox/",
    "https://tokama.dev/docs/linux-sandbox?a=1",
    "https://tokama.dev/docs/linux-sandbox#x",
    "https://tokama.dev/docs/linux-sandbox-other",
    "https://tokama.dev.evil.example/docs/linux-sandbox",
    "https://tokama.dev/privacy",
    "https://tokama.dev/privacy/?id=1",
  ])("refuses %s, near the sandbox page", (url) => {
    expect(isWebsiteUrl(url)).toBe(false);
  });

  it("opens the support mail address, and no other mail address or mail text", () => {
    expect(websiteHref("mailto:hello@tokama.dev")).toBe("mailto:hello@tokama.dev");
    for (const url of ["mailto:other@tokama.dev", "mailto:hello@tokama.dev?subject=x", "mailto:hello@tokama.dev,other@example.com", "mailto:hello@tokama.dev.example.com"]) expect(websiteHref(url)).toBeUndefined();
  });

  it("keeps the Help address on the docs index", () => {
    expect(DOCS_URL).toBe("https://tokama.dev/docs/");
  });

  it("gives the parsed, checked address to open, not the string it was given", () => {
    expect(websiteHref("HTTPS://TOKAMA.DEV/docs/install-git")).toBe("https://tokama.dev/docs/install-git");
    expect(websiteHref("https://tokama.dev")).toBe("https://tokama.dev/");
    expect(websiteHref("https://tokama.dev/docs/install-git?x=1")).toBeUndefined();
    expect(websiteHref("not a url")).toBeUndefined();
  });

  it("accepts the address Help opens", () => {
    expect(isWebsiteUrl(DOCS_URL)).toBe(true);
  });

  it.each([
    "http://tokama.dev/",
    "http://tokama.dev/docs/install-git",
    "https://tokama.dev/docs",
    "https://tokama.dev/docs/install-git/",
    "https://tokama.dev/docs/install-git?a=1",
    "https://tokama.dev/docs/install-git#x",
    "https://tokama.dev/docs/install-git/../../account",
    "https://tokama.dev/docs/install-codex",
    "https://tokama.dev/docs/other",
    "https://tokama.dev/docs/?",
    "https://tokama.dev:8443/docs/install-git",
    "https://user@tokama.dev/docs/install-git",
    "https://tokama.dev.evil.example/docs/install-git",
    "https://tokama.ai/docs/install-git",
    "https://tokama.dev/?a=1",
    "https://tokama.dev/#x",
    "https://tokama.dev:8443/",
    "https://user@tokama.dev/",
    "https://tokama.dev.evil.example/",
    "https://evil.example/https://tokama.dev/",
    "https://tokama.ai/",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "tokama.dev",
    "",
  ])("refuses %s", (url) => {
    expect(isWebsiteUrl(url)).toBe(false);
  });
});

describe("backgroundModeEnabled", () => {
  it.each([
    ["1", false, "darwin", true],
    ["1", true, "darwin", false],
    ["1", false, "linux", false],
    [undefined, false, "darwin", false],
    ["true", false, "darwin", false],
  ] as const)("TOKAMA_E2E=%s, packaged %s, %s: %s", (value, isPackaged, platform, expected) => {
    expect(backgroundModeEnabled(value, isPackaged, platform)).toBe(expected);
  });
});

describe("e2eEnabled", () => {
  it("is on for TOKAMA_E2E=1 in an unpackaged app, on every platform", () => {
    expect(e2eEnabled("1", false)).toBe(true);
    expect(e2eEnabled("1", true)).toBe(false);
    expect(e2eEnabled("0", false)).toBe(false);
    expect(e2eEnabled(undefined, false)).toBe(false);
  });
});
