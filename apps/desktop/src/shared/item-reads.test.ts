import type { ItemRecord } from "@tokama/core";
import { describe, expect, it } from "vitest";
import { alsoRead, moreRepos, openedText, placeIn, shortCommit, spreadOf } from "./item-reads.js";

const reads = [
  { repoId: "orders-api", folder: "orders-api", role: "main", branch: "main", commit: "4f1c2aa0000000000000000000000000000000aa", opened: 14 },
  { repoId: "payments-api", folder: "payments-api", role: "also", branch: "main", opened: 9 },
  { repoId: "inventory-service", folder: "inventory-service", role: "also", branch: "develop", opened: 3 },
] as unknown as NonNullable<ItemRecord["reads"]>;

describe("moreRepos", () => {
  it("counts the repos only read and names them for the tooltip", () => {
    expect(moreRepos({ reads })).toEqual({ text: "+ 2 more", names: "Also reads payments-api and inventory-service" });
    expect(alsoRead({ reads }).map((read) => read.repoId)).toEqual(["payments-api", "inventory-service"]);
  });

  it("is nothing for an item of one repo", () => {
    expect(moreRepos({})).toBeUndefined();
    expect(alsoRead({})).toEqual([]);
  });
});

describe("placeIn", () => {
  it("matches the first part of a path to a folder by equality", () => {
    expect(placeIn("payments-api/db/schema.sql:42", reads)).toEqual({ repoId: "payments-api", rest: "db/schema.sql:42" });
  });

  it("matches nothing for a path with no folder, an unknown folder, or a folder that only starts the same", () => {
    expect(placeIn("db/schema.sql:42", reads)).toBeUndefined();
    expect(placeIn("billing-web/src/form.tsx:12", reads)).toBeUndefined();
    expect(placeIn("payments-api-v2/db/schema.sql", reads)).toBeUndefined();
    expect(placeIn("/payments-api/db", reads)).toBeUndefined();
    expect(placeIn("payments-api", reads)).toBeUndefined();
  });

  it("uses the folder, not the repo id", () => {
    const renamed = [{ repoId: "payments-api", folder: "payments-api-2" }] as never;
    expect(placeIn("payments-api-2/a.ts", renamed)).toEqual({ repoId: "payments-api", rest: "a.ts" });
    expect(placeIn("payments-api/a.ts", renamed)).toBeUndefined();
  });
});

describe("openedText", () => {
  it("says at least N files, one file, and never turns an unknown count into none", () => {
    expect(openedText({ opened: 14 })).toBe("opened at least 14 files");
    expect(openedText({ opened: 1 })).toBe("opened at least 1 file");
    expect(openedText({})).toBe("not known");
  });

  it("says a repo in the agent's folder with no file opened is not nothing sent", () => {
    expect(openedText({ opened: 0 })).toBe("in the agent's folder, no file opened");
    expect(openedText({ opened: 0 }, 3)).toBe("in the agent's folder, no file opened with its file tools · it may have read some through its 3 commands");
    expect(openedText({ opened: 5 }, 3)).toBe("opened at least 5 files");
  });
});

describe("shortCommit", () => {
  it("keeps the first 7 characters", () => expect(shortCommit("4f1c2aa0000000")).toBe("4f1c2aa"));
});

describe("spreadOf", () => {
  const where = ["payments-api/db/schema.sql:42", "payments-api/src/customers/sync.ts:118", "orders-api/src/clients/payments.ts:64", "orders-api/src/orders/render.ts:57"];

  it("tags each line with its repo, counts the repos with lines and names the repos read with none", () => {
    expect(spreadOf(where, reads)).toEqual({
      placed: [
        { repoId: "payments-api", rest: "db/schema.sql:42" },
        { repoId: "payments-api", rest: "src/customers/sync.ts:118" },
        { repoId: "orders-api", rest: "src/clients/payments.ts:64" },
        { repoId: "orders-api", rest: "src/orders/render.ts:57" },
      ],
      found: 2,
      quiet: ["inventory-service"],
    });
  });

  it("shows a line that names no repo as written, and does not count it", () => {
    expect(spreadOf(["payments-api/a.ts:1", "billing-web/src/form.tsx:12", undefined], reads)).toEqual({
      placed: [{ repoId: "payments-api", rest: "a.ts:1" }, undefined, undefined],
      found: 1,
      quiet: ["orders-api", "inventory-service"],
    });
  });

  it("names no quiet repo when its files opened are 0 or not known", () => {
    const some = [{ ...reads[0]! }, { ...reads[1]!, opened: 0 }, { repoId: "inventory-service", folder: "inventory-service", role: "also" }] as never;
    expect(spreadOf(["orders-api/a.ts:1"], some)?.quiet).toEqual([]);
  });

  it("names no quiet repo when the record dropped lines: the dropped ones may be about it", () => {
    const five = ["orders-api/a.ts:1", "orders-api/b.ts:2", "orders-api/c.ts:3", "orders-api/d.ts:4", "orders-api/e.ts:5"];
    expect(spreadOf(five, reads)?.quiet).toEqual(["payments-api", "inventory-service"]);
    expect(spreadOf(five, reads, 1)?.quiet).toEqual([]);
  });

  it("is dormant without evidence lines or for an item of one repo", () => {
    expect(spreadOf([], reads)).toBeUndefined();
    expect(spreadOf(where, [reads[0]!])).toBeUndefined();
  });
});
