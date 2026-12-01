import { describe, expect, it } from "vitest";
import { engineAction, engineStale, olderBuild } from "./version.js";

describe("olderBuild", () => {
  it("is true only when both are plain releases and the engine's is lower", () => {
    expect(olderBuild("0.1.0", "0.1.1")).toBe(true);
    expect(olderBuild("0.1.9", "0.2.0")).toBe(true);
    expect(olderBuild("0.9.9", "1.0.0")).toBe(true);
    expect(olderBuild("0.1.1", "0.1.1")).toBe(false);
    expect(olderBuild("0.1.2", "0.1.1")).toBe(false);
    expect(olderBuild("1.0.0", "0.9.9")).toBe(false);
  });

  it("never compares a dev build, a pre-release or a missing version", () => {
    expect(olderBuild("0.0.0", "0.1.0")).toBe(false);
    expect(olderBuild("0.1.0", "0.0.0")).toBe(false);
    expect(olderBuild("0.1.0-beta.1", "0.1.0")).toBe(false);
    expect(olderBuild("0.1.0", "0.1.0+abc")).toBe(false);
    expect(olderBuild(undefined, "0.1.0")).toBe(false);
    expect(olderBuild("0.1.0", undefined)).toBe(false);
  });
});

describe("engineAction", () => {
  const app = { apiVersion: 15, appVersion: "0.2.0" };

  it("uses an engine of the same build, idle or not", () => {
    expect(engineAction({ apiVersion: 15, engineVersion: "0.2.0", runningItems: 0 }, app)).toBe("use");
    expect(engineAction({ apiVersion: 15, engineVersion: "0.2.0", runningItems: 3 }, app)).toBe("use");
    expect(engineAction({ apiVersion: 15, engineVersion: "0.2.0" }, app)).toBe("use");
  });

  it("replaces an older idle engine, of an older API or of the same API with a lower build", () => {
    expect(engineAction({ apiVersion: 14, engineVersion: "0.1.0", runningItems: 0 }, app)).toBe("replace");
    expect(engineAction({ apiVersion: 14, runningItems: 0 }, app)).toBe("replace");
    expect(engineAction({ apiVersion: 15, engineVersion: "0.1.0", runningItems: 0 }, app)).toBe("replace");
  });

  it("treats an engine with another approval key like an older build: replaced when idle, used when busy", () => {
    expect(engineAction({ apiVersion: 15, engineVersion: "0.2.0", runningItems: 0 }, app, true)).toBe("replace");
    expect(engineAction({ apiVersion: 15, engineVersion: "0.2.0", runningItems: 2 }, app, true)).toBe("use");
    expect(engineAction({ apiVersion: 15, engineVersion: "0.2.0" }, app, true)).toBe("use");
    expect(engineAction({ apiVersion: 16, engineVersion: "0.2.0", runningItems: 0 }, app, true)).toBe("newer");
  });

  it("replaces an engine with another approval key only where the app can compare itself with it: an installed app a plain release, a dev app a dev engine", () => {
    const dev = { apiVersion: 15 };
    expect(engineAction({ apiVersion: 15, engineVersion: "0.0.0", runningItems: 0 }, app, true)).toBe("use");
    expect(engineAction({ apiVersion: 15, runningItems: 0 }, app, true)).toBe("use");
    expect(engineAction({ apiVersion: 15, engineVersion: "0.0.0", runningItems: 0 }, dev, true)).toBe("replace");
    expect(engineAction({ apiVersion: 15, engineVersion: "0.2.0", runningItems: 0 }, dev, true)).toBe("use");
    expect(engineAction({ apiVersion: 15, runningItems: 0 }, dev, true)).toBe("use");
  });

  it("uses a busy older engine of the same API, and one that did not say how busy it is", () => {
    expect(engineAction({ apiVersion: 15, engineVersion: "0.1.0", runningItems: 2 }, app)).toBe("use");
    expect(engineAction({ apiVersion: 15, engineVersion: "0.1.0" }, app)).toBe("use");
  });

  it("asks about a busy older engine of another API, and about one that did not say how busy it is", () => {
    expect(engineAction({ apiVersion: 14, engineVersion: "0.1.0", runningItems: 2 }, app)).toBe("ask");
    expect(engineAction({ apiVersion: 14, engineVersion: "0.1.0" }, app)).toBe("ask");
    expect(engineAction({ apiVersion: 1 }, app)).toBe("ask");
  });

  it("uses a newer engine of the same API, however busy", () => {
    expect(engineAction({ apiVersion: 15, engineVersion: "0.3.0", runningItems: 0 }, app)).toBe("use");
    expect(engineAction({ apiVersion: 15, engineVersion: "0.3.0", runningItems: 4 }, app)).toBe("use");
  });

  it("never stops a newer engine of another API", () => {
    expect(engineAction({ apiVersion: 16, engineVersion: "0.3.0", runningItems: 0 }, app)).toBe("newer");
    expect(engineAction({ apiVersion: 16, runningItems: 5 }, app)).toBe("newer");
  });

  it("compares builds only for a packaged app, and only plain releases", () => {
    const dev = { apiVersion: 15 };
    expect(engineAction({ apiVersion: 15, engineVersion: "0.1.0", runningItems: 0 }, dev)).toBe("use");
    expect(engineAction({ apiVersion: 15, engineVersion: "0.1.0", runningItems: 0 }, { apiVersion: 15, appVersion: "0.0.0" })).toBe("use");
    expect(engineAction({ apiVersion: 15, engineVersion: "0.0.0", runningItems: 0 }, app)).toBe("use");
    expect(engineAction({ apiVersion: 15, engineVersion: "dev", runningItems: 0 }, app)).toBe("use");
  });

  describe("a dev app that has built files (newest at 2000)", () => {
    const dev = { apiVersion: 15, newestBuildAt: 2000 };
    const devEngine = (startedAt: number | undefined, runningItems: number | undefined) => ({ apiVersion: 15, engineVersion: "0.0.0", ...(startedAt !== undefined && { startedAt }), ...(runningItems !== undefined && { runningItems }) });

    it("replaces an idle dev engine that started before the build, and uses a busy one", () => {
      expect(engineAction(devEngine(1999, 0), dev)).toBe("replace");
      expect(engineAction(devEngine(1999, 2), dev)).toBe("use");
      expect(engineAction(devEngine(1999, undefined), dev)).toBe("use");
      expect(engineStale(devEngine(1999, 2), dev)).toBe(true);
    });

    it("uses a dev engine that started at or after the build", () => {
      expect(engineAction(devEngine(2000, 0), dev)).toBe("use");
      expect(engineAction(devEngine(2001, 0), dev)).toBe("use");
      expect(engineStale(devEngine(2001, 0), dev)).toBe(false);
    });

    it("leaves alone an engine it cannot compare: an installed release, an odd label, or one with no start time", () => {
      expect(engineAction({ apiVersion: 15, engineVersion: "0.1.0", startedAt: 1, runningItems: 0 }, dev)).toBe("use");
      expect(engineAction({ apiVersion: 15, engineVersion: "dev", startedAt: 1, runningItems: 0 }, dev)).toBe("use");
      expect(engineAction({ apiVersion: 15, startedAt: 1, runningItems: 0 }, dev)).toBe("use");
      expect(engineAction(devEngine(undefined, 0), dev)).toBe("use");
    });

    it("never compares start times without built files, or for another API", () => {
      expect(engineAction(devEngine(1, 0), { apiVersion: 15 })).toBe("use");
      expect(engineStale({ apiVersion: 14, engineVersion: "0.0.0", startedAt: 1 }, dev)).toBe(false);
    });
  });

  it("still replaces an older API engine in a dev build, which has no build to compare", () => {
    expect(engineAction({ apiVersion: 14, runningItems: 0 }, { apiVersion: 15 })).toBe("replace");
  });
});
