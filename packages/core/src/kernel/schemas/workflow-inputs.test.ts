import { describe, expect, it } from "vitest";
import { API_VERSION } from "./api.js";
import { checkStartInputs, InputDefSchema, InputDefsSchema, InputValuesSchema, MAX_INPUT_REPLY_CHARS, MAX_INPUTS, MAX_TEXT_BYTES, startInputsReply as replyFor, StartInputsSchema, type InputDef, type InputValues } from "./workflow-inputs.js";

// The branded input ids are not what a test writes: plain ids and values go in, as they come off the log.
const startInputsReply = (declared: readonly { id: string; label: string; type: InputDef["type"] }[], values: Record<string, string> | undefined) => replyFor(declared as InputDef[], values as InputValues | undefined);

const DECLARED = [
  { id: "environment", label: "Environment", type: "choice", options: ["prod", "staging"], required: true },
  { id: "ticket", label: "Ticket id", type: "line", required: false },
  { id: "alert", label: "Alert", type: "text", required: true },
] as unknown as InputDef[];

const checked = (sent: Record<string, string> | undefined, declared = DECLARED) => checkStartInputs(declared, sent);
const refused = (sent: Record<string, string> | undefined, declared = DECLARED): string => {
  const result = checked(sent, declared);
  if (result.ok) throw new Error(`expected a refusal, got ${JSON.stringify(result.value)}`);
  return result.error;
};
const GOOD = { environment: "prod", alert: "p95 1.8s on /orders" };

describe("checkStartInputs", () => {
  it("keeps the inputs that were given, as written", () => {
    expect(checked({ ...GOOD, ticket: "NW-1042" })).toEqual({ ok: true, value: { environment: "prod", ticket: "NW-1042", alert: "p95 1.8s on /orders" } });
    expect(checked(GOOD)).toEqual({ ok: true, value: GOOD });
  });

  it("gives nothing for a workflow with no inputs and nothing sent, and also when the optional ones are empty", () => {
    expect(checked(undefined, [])).toEqual({ ok: true, value: undefined });
    expect(checked({}, [])).toEqual({ ok: true, value: undefined });
    expect(checked({ ticket: "" }, [DECLARED[1]!])).toEqual({ ok: true, value: undefined });
    expect(checked({ ticket: "   " }, [DECLARED[1]!])).toEqual({ ok: true, value: undefined });
  });

  it("refuses a required input that is missing, empty or only spaces, naming its label", () => {
    const missing = 'The input "Environment" is required: give it a value.';
    expect(refused({ alert: "x" })).toBe(missing);
    expect(refused({ environment: "", alert: "x" })).toBe(missing);
    expect(refused({ environment: " \n ", alert: "x" })).toBe(missing);
    expect(refused({ environment: "prod" })).toBe('The input "Alert" is required: give it a value.');
    expect(refused({ environment: "prod", alert: " \n\t " })).toBe('The input "Alert" is required: give it a value.');
    expect(refused(undefined)).toBe(missing);
  });

  it("refuses an id the workflow does not have, and says which it has", () => {
    expect(refused({ ...GOOD, tiket: "x" })).toBe('This workflow has no input "tiket". Its inputs are environment, ticket, alert.');
    expect(refused({ anything: "x" }, [])).toBe('This workflow has no input "anything". This workflow takes no inputs.');
    // A name every object has is not an input of the workflow.
    expect(refused({ ...GOOD, toString: "x" })).toContain('no input "toString"');
    expect(refused(JSON.parse('{"__proto__": "x"}') as Record<string, string>)).toContain('no input "__proto__"');
  });

  it("does not take an input named like a property of every object as given", () => {
    const declared = [{ id: "constructor", label: "Constructor", type: "line", required: true }] as unknown as InputDef[];
    expect(refused({}, declared)).toBe('The input "Constructor" is required: give it a value.');
    expect(checked({ constructor: "x" }, declared)).toEqual({ ok: true, value: { constructor: "x" } });
  });

  it("refuses a choice outside its options, also for a value that differs only by spaces or case", () => {
    const outside = 'The input "Environment" must be one of: prod, staging.';
    expect(refused({ ...GOOD, environment: "dev" })).toBe(outside);
    expect(refused({ ...GOOD, environment: " prod" })).toBe(outside);
    expect(refused({ ...GOOD, environment: "Prod" })).toBe(outside);
    expect(refused({ ...GOOD, environment: "prod\n" })).toBe(outside);
    expect(checked({ ...GOOD, environment: "staging" }).ok).toBe(true);
  });

  describe("a line", () => {
    it("loses the spaces around it and nothing else", () => {
      expect(checked({ ...GOOD, ticket: "  NW 1042  \n" })).toEqual({ ok: true, value: { ...GOOD, ticket: "NW 1042" } });
    });

    it("may hold 200 characters, not 201, and the cap counts after the spaces are taken off", () => {
      expect(checked({ ...GOOD, ticket: "t".repeat(200) }).ok).toBe(true);
      expect(checked({ ...GOOD, ticket: ` ${"t".repeat(200)} ` }).ok).toBe(true);
      expect(refused({ ...GOOD, ticket: "t".repeat(201) })).toBe('The input "Ticket id" is longer than 200 characters.');
    });

    it.each([
      ["a line break", "NW\n1042"],
      ["a carriage return", "NW\r1042"],
      ["a tab", "NW\t1042"],
      ["a null byte", "NW\u00001042"],
      ["an escape", "NW\u001b[31m1042"],
      ["a next line", "NW\u00851042"],
      ["a line separator", "NW\u20281042"],
      ["a paragraph separator", "NW\u20291042"],
      ["a right-to-left override", "NW\u202e1042"],
      ["a bidi isolate", "NW\u20661042"],
    ])("refuses %s inside it", (_what, ticket) => {
      expect(refused({ ...GOOD, ticket })).toBe('The input "Ticket id" must be one line with no control characters.');
    });

    it("takes the letters of other scripts and emoji", () => {
      expect(checked({ ...GOOD, ticket: "Ärger 注文 🚀" }).ok).toBe(true);
    });
  });

  describe("a text", () => {
    it("keeps every character as written, spaces and line breaks included", () => {
      const alert = "  line one\r\n\tline two  \n\n";
      expect(checked({ ...GOOD, alert })).toEqual({ ok: true, value: { ...GOOD, alert } });
    });

    it("may hold 64 KiB in bytes, not one more", () => {
      expect(checked({ ...GOOD, alert: "a".repeat(MAX_TEXT_BYTES) }).ok).toBe(true);
      expect(refused({ ...GOOD, alert: "a".repeat(MAX_TEXT_BYTES + 1) })).toBe('The input "Alert" is longer than 64 KiB.');
      // Fewer characters than the cap, more bytes.
      expect(refused({ ...GOOD, alert: "ä".repeat(MAX_TEXT_BYTES / 2 + 1) })).toBe('The input "Alert" is longer than 64 KiB.');
      expect(checked({ ...GOOD, alert: "ä".repeat(MAX_TEXT_BYTES / 2) }).ok).toBe(true);
    });

    it.each([
      ["a null byte", "a\u0000b"],
      ["a delete", "a\u007fb"],
      ["a C1 control", "a\u009bb"],
    ])("refuses %s, naming the line", (_what, alert) => {
      expect(refused({ ...GOOD, alert })).toBe('The input "Alert" has a control character on line 1 that Tokama does not accept (line breaks, tabs and colour codes are fine).');
    });

    it("names the line of the first refused character, counting every kind of line break, and never the value", () => {
      const message = refused({ ...GOOD, alert: "one\ntwo\r\nthree\rfour\u0000 secret-token" });
      expect(message).toContain("on line 4 ");
      expect(message).not.toContain("secret-token");
    });

    it("keeps terminal colour codes, byte for byte", () => {
      const alert = "\u001b[31mERROR\u001b[0m boom\n\u001b[2Kdone";
      const result = checked({ ...GOOD, alert });
      expect(result.ok && Object.values(result.value ?? {}).includes(alert)).toBe(true);
    });
  });

  it("names the input by its label, as the workflow wrote it", () => {
    const declared = [{ id: "ticket", label: 'The "ticket" id', type: "line", required: true }] as unknown as InputDef[];
    expect(refused({}, declared)).toBe('The input "The \\"ticket\\" id" is required: give it a value.');
  });

  it("refuses a value that is not text", () => {
    expect(refused({ ...GOOD, ticket: 5 as never })).toBe('The input "Ticket id" must be text.');
  });
});

describe("the declared inputs and the kept values", () => {
  const def = { id: "pick", label: "Pick", type: "choice", options: ["a", "b"], required: false };

  it("take a choice with options, and a line or a text without", () => {
    expect(InputDefSchema.safeParse(def).success).toBe(true);
    expect(InputDefSchema.safeParse({ id: "t", label: "T", type: "line", required: true }).success).toBe(true);
  });

  it("refuse options on a line, none on a choice, one option, and the same option twice", () => {
    expect(InputDefSchema.safeParse({ ...def, type: "line" }).success).toBe(false);
    expect(InputDefSchema.safeParse({ id: "t", label: "T", type: "choice", required: true }).success).toBe(false);
    expect(InputDefSchema.safeParse({ ...def, options: ["a"] }).success).toBe(false);
    expect(InputDefSchema.safeParse({ ...def, options: ["a", "a"] }).success).toBe(false);
  });

  it("refuse a label or option with a line break, and an unknown field", () => {
    expect(InputDefSchema.safeParse({ ...def, label: "P\nick" }).success).toBe(false);
    expect(InputDefSchema.safeParse({ ...def, options: ["a", "b\nc"] }).success).toBe(false);
    expect(InputDefSchema.safeParse({ ...def, extra: 1 }).success).toBe(false);
  });

  it("allow ten inputs with different ids, and no more", () => {
    const some = (count: number) => Array.from({ length: count }, (_, i) => ({ id: `in-${i}`, label: "L", type: "line", required: false }));
    expect(InputDefsSchema.safeParse(some(10)).success).toBe(true);
    expect(InputDefsSchema.safeParse(some(11)).success).toBe(false);
    expect(InputDefsSchema.safeParse([some(1)[0], some(1)[0]]).success).toBe(false);
  });

  it("keep a value that is not empty under an input id, and no more than ten", () => {
    expect(InputValuesSchema.safeParse({ ticket: "x" }).success).toBe(true);
    expect(InputValuesSchema.safeParse({ ticket: "" }).success).toBe(false);
    expect(InputValuesSchema.safeParse({ "Bad Id": "x" }).success).toBe(false);
    expect(InputValuesSchema.safeParse(Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`in-${i}`, "x"]))).success).toBe(false);
  });
});

describe("startInputsReply", () => {
  it("lists each declared input in declared order with label and type; one left empty has no value", () => {
    const reply = startInputsReply(DECLARED, { alert: "p95 1.8s\nsecond line", environment: "prod" });
    expect(reply).toEqual({
      inputs: [
        { id: "environment", label: "Environment", type: "choice", value: "prod", chars: 4, truncated: false },
        { id: "ticket", label: "Ticket id", type: "line", truncated: false },
        { id: "alert", label: "Alert", type: "text", value: "p95 1.8s\nsecond line", chars: 20, truncated: false },
      ],
    });
    expect(StartInputsSchema.safeParse(reply).success).toBe(true);
  });

  it("lists every declared input as not given for an item without values, and nothing for a workflow without inputs", () => {
    const reply = startInputsReply(DECLARED, undefined);
    expect(reply.inputs.map((input) => [input.id, input.value, input.truncated])).toEqual([["environment", undefined, false], ["ticket", undefined, false], ["alert", undefined, false]]);
    expect(startInputsReply([], undefined)).toEqual({ inputs: [] });
  });

  it("follows the workflow the item has: an input added later is not listed, and a value without a declared input is left out", () => {
    const atStart = DECLARED.slice(0, 2);
    expect(startInputsReply(atStart, { environment: "prod" }).inputs.map((input) => input.id)).toEqual(["environment", "ticket"]);
    expect(startInputsReply([], { ticket: "NW-1042" })).toEqual({ inputs: [] });
  });

  it("cuts a value over the reply cap, ends it with the cut mark, and gives its full length", () => {
    const { inputs } = startInputsReply(DECLARED, { alert: "a".repeat(MAX_INPUT_REPLY_CHARS + 1), environment: "b".repeat(MAX_INPUT_REPLY_CHARS) });
    expect(inputs[2]).toMatchObject({ id: "alert", truncated: true, chars: MAX_INPUT_REPLY_CHARS + 1 });
    expect(inputs[2]!.value).toHaveLength(MAX_INPUT_REPLY_CHARS);
    expect(inputs[2]!.value!.endsWith("…")).toBe(true);
    // A value of exactly the cap is whole.
    expect(inputs[0]).toMatchObject({ id: "environment", truncated: false, chars: MAX_INPUT_REPLY_CHARS });
    expect(inputs[0]!.value).toHaveLength(MAX_INPUT_REPLY_CHARS);
  });

  it("keeps ten of the largest values under the 1 MiB message limit (less its margin), also when each quote, line break and control character is escaped", () => {
    const declared = Array.from({ length: MAX_INPUTS }, (_, i) => ({ id: `in-${i}`, label: "L".repeat(60), type: "text" as const }));
    for (const unit of ['"', "\n", String.fromCharCode(0x1b), "\\"]) {
      const values = Object.fromEntries(declared.map(({ id }) => [id, unit.repeat(MAX_TEXT_BYTES)]));
      const reply = startInputsReply(declared, values);
      expect(reply.inputs.every((input) => input.truncated)).toBe(true);
      expect(Buffer.byteLength(JSON.stringify({ apiVersion: API_VERSION, kind: "reply", requestId: "r1", result: { ok: true, data: reply } }))).toBeLessThan(1024 * 1024 - 4096);
    }
  });

  it("does not split a pair of surrogates at the cut", () => {
    const { inputs } = startInputsReply([DECLARED[1]!], { ticket: "a".repeat(MAX_INPUT_REPLY_CHARS - 2) + "😀😀" });
    expect(inputs[0]!.truncated).toBe(true);
    expect(inputs[0]!.value!.at(-2)).not.toBe("\ud83d");
    expect(/[\ud800-\udbff](?![\udc00-\udfff])/.test(inputs[0]!.value!)).toBe(false);
  });
});
