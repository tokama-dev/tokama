// The inputs a workflow asks for at Start: the file's shape, the rules between a type and its
// options, and the references to them in a step's instructions.
import { describe, expect, it } from "vitest";
import type { WorkflowRef } from "../../kernel/schemas/index.js";
import { validateWorkflow, type AgentLocation } from "./validate.js";

const AGENTS: ReadonlyMap<string, AgentLocation> = new Map([
  ["local-analyst", { cloud: false }],
  ["cloud-analyst", { cloud: true }],
]);

const validate = (text: string) => validateWorkflow(text, { ref: "personal/look" as WorkflowRef, source: { kind: "personal" }, agents: AGENTS });
const problems = async (text: string) => {
  const result = await validate(text);
  if (result.ok) throw new Error("expected problems, got a workflow");
  return result.error;
};
const record = async (text: string) => {
  const result = await validate(text);
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.value;
};

const BASE = `format: 1
name: Look into it
inputs:
  environment: { label: Environment, type: choice, options: [prod, staging], required: true }
  ticket: { label: Ticket id, type: line }
  alert: { label: Alert, type: text, required: true }
steps:
  - id: look
    name: Look
    agent: local-analyst
    instructions: Look at the alert and the environment.
    done_when: you approve
finish: [findings]
`;
const edit = (from: string, to: string, base = BASE) => {
  if (!base.includes(from)) throw new Error(`not in the text: ${from}`);
  return base.replace(from, to);
};
/** A workflow whose inputs block is the given lines, indented. */
const withInputs = (...lines: string[]) => edit(/inputs:\n(?: {2}.*\n)+/.exec(BASE)![0], `inputs:\n${lines.map((line) => `  ${line}\n`).join("")}`);

describe("the inputs of a workflow", () => {
  it("are kept in file order with every default filled in", async () => {
    const workflow = await record(BASE);
    expect(workflow.inputs).toEqual([
      { id: "environment", label: "Environment", type: "choice", options: ["prod", "staging"], required: true },
      { id: "ticket", label: "Ticket id", type: "line", required: false },
      { id: "alert", label: "Alert", type: "text", required: true },
    ]);
  });

  it("keep the order of the file also for ids that look like whole numbers, which a plain object would put first", async () => {
    const workflow = await record(withInputs("ticket: { label: Ticket, type: line }", "'2': { label: Two, type: line }", "'1': { label: One, type: line }"));
    expect(workflow.inputs.map((input) => input.id)).toEqual(["ticket", "2", "1"]);
  });

  it("are empty for a workflow that declares none", async () => {
    expect((await record(edit(/inputs:\n(?: {2}.*\n)+/.exec(BASE)![0], ""))).inputs).toEqual([]);
  });

  it("take the ids that steps take, and the ids of Object.prototype too", async () => {
    const workflow = await record(withInputs("constructor: { label: Constructor, type: line }", "to-string: { label: Other, type: line }"));
    expect(workflow.inputs.map((input) => input.id)).toEqual(["constructor", "to-string"]);
  });

  it("allow ten, and refuse eleven", async () => {
    const lines = (count: number) => Array.from({ length: count }, (_, i) => `in-${i}: { label: Input ${i}, type: line }`);
    expect((await record(withInputs(...lines(10)))).inputs).toHaveLength(10);
    expect(await problems(withInputs(...lines(11)))).toEqual([{ line: 4, message: `"inputs" has more than 10 entries.` }]);
  });

  it("allow a label of 60 characters and an option of 200, and refuse more", async () => {
    const label = "l".repeat(60);
    const option = "o".repeat(200);
    await record(withInputs(`pick: { label: ${label}, type: choice, options: [${option}, b] }`));
    expect(await problems(withInputs(`pick: { label: ${label}x, type: line }`))).toEqual([{ line: 4, message: `Input "pick": "label" is longer than 60 characters.` }]);
    const long = await problems(withInputs(`pick: { label: Pick, type: choice, options: [${option}x, b] }`));
    expect(long).toHaveLength(1);
    expect(long[0]!.message).toBe(`Input "pick": "options" is longer than 200 characters.`);
  });

  it("refuse an id that is not a name, and name the id", async () => {
    const found = await problems(withInputs("Bad_Id: { label: Bad, type: line }"));
    expect(found).toHaveLength(1);
    expect(found[0]!.message).toContain('"Bad_Id" is not a valid id');
  });

  it("refuse a missing label or type, an unknown type with a suggestion, and an unknown field with a suggestion", async () => {
    expect(await problems(withInputs("ticket: { type: line }"))).toEqual([{ line: 4, message: `Input "ticket": "label" is missing.` }]);
    expect(await problems(withInputs("ticket: { label: Ticket }"))).toEqual([{ line: 4, message: `Input "ticket": "type" is missing.` }]);
    expect(await problems(withInputs("ticket: { label: Ticket, type: lien }"))).toEqual([{ line: 4, message: `Input "ticket": "type" must be text, line or choice. Did you mean "line"?` }]);
    expect(await problems(withInputs("ticket: { lable: Ticket, label: Ticket, type: line }"))).toEqual([{ line: 4, message: `"ticket" has an unknown field "lable". Did you mean "label"?` }]);
    expect(await problems(withInputs("ticket: { label: Ticket, type: line, required: yes-please }"))).toEqual([{ line: 4, message: `Input "ticket": "required" must be true or false.` }]);
  });

  it("refuse a label with a line break or a control character", async () => {
    const found = await problems(withInputs(`ticket: { label: "Ticket\\nid", type: line }`));
    expect(found).toEqual([{ line: 4, message: `Input "ticket": "label" must be one line with no control characters.` }]);
    expect(await problems(withInputs(`ticket: { label: "Ticket\\u202Eid", type: line }`))).toHaveLength(1);
  });

  describe("of type choice", () => {
    it("need 2 to 20 options", async () => {
      const need = `Input "pick" is a choice, so it needs 2 to 20 options: add options: [prod, staging].`;
      expect(await problems(withInputs("pick: { label: Pick, type: choice }"))).toEqual([{ line: 4, message: need }]);
      expect(await problems(withInputs("pick: { label: Pick, type: choice, options: [prod] }"))).toEqual([{ line: 4, message: need }]);
      const twenty = Array.from({ length: 20 }, (_, i) => `o${i}`).join(", ");
      expect((await record(withInputs(`pick: { label: Pick, type: choice, options: [${twenty}] }`))).inputs[0]!.options).toHaveLength(20);
      expect(await problems(withInputs(`pick: { label: Pick, type: choice, options: [${twenty}, o20] }`))).toEqual([{ line: 4, message: `Input "pick": "options" has more than 20 entries.` }]);
    });

    it("refuse an option twice, an empty option and an option with a line break", async () => {
      expect(await problems(withInputs("pick: { label: Pick, type: choice, options: [prod, prod] }"))).toEqual([{ line: 4, message: `Input "pick" lists the same option twice.` }]);
      expect(await problems(withInputs(`pick: { label: Pick, type: choice, options: [prod, ""] }`))).toEqual([{ line: 4, message: `Input "pick": "options" must not be empty.` }]);
      expect(await problems(withInputs(`pick: { label: Pick, type: choice, options: [prod, "stag\\ning"] }`))).toEqual([
        { line: 4, message: `Input "pick": "options" must be one line with no control characters.` },
      ]);
    });
  });

  it("refuse options on a line or a text input", async () => {
    expect(await problems(withInputs("ticket: { label: Ticket, type: line, options: [a, b] }"))).toEqual([
      { line: 4, message: `Input "ticket" has options, but it is a line input; options belong to type: choice.` },
    ]);
    expect(await problems(withInputs("note: { label: Note, type: text, options: [a, b] }"))).toEqual([
      { line: 4, message: `Input "note" has options, but it is a text input; options belong to type: choice.` },
    ]);
  });

  it("can be referenced by any step, however often", async () => {
    const text = edit(
      "    instructions: Look at the alert and the environment.\n    done_when: you approve\n",
      "    instructions: Look at {{ inputs.alert }} in {{ inputs.environment }}, then {{ inputs.alert }} again; ticket {{inputs.ticket}}.\n    done_when: you approve\n  - id: second\n    name: Second\n    agent: local-analyst\n    instructions: Check {{ inputs.environment }}.\n",
    );
    expect((await record(text)).steps).toHaveLength(2);
  });
});

describe("a reference to an input", () => {
  const using = (reference: string) => edit("Look at the alert and the environment.", `Look at ${reference}.`);
  const NOT = (reference: string, how: string) => `Step "look" uses {{ ${reference} }} in its instructions. ${how}`;
  const LIST = "Its inputs are environment, ticket, alert.";

  it("to an input the workflow does not declare is a problem with a suggestion", async () => {
    expect(await problems(using("{{ inputs.tiket }}"))).toEqual([{ line: 11, message: NOT("inputs.tiket", `The workflow has no input "tiket". Did you mean "ticket"? ${LIST}`) }]);
    expect(await problems(using("{{ inputs.something-else }}"))).toEqual([{ line: 11, message: NOT("inputs.something-else", `The workflow has no input "something-else". ${LIST}`) }]);
  });

  it("must be exactly inputs.<id>", async () => {
    const shape = "An input is written {{ inputs.<id> }}, with the id of one of the workflow's inputs.";
    expect(await problems(using("{{ inputs.ticket.text }}"))).toEqual([{ line: 11, message: NOT("inputs.ticket.text", `${shape} ${LIST}`) }]);
    expect(await problems(using("{{ inputs.Ticket }}"))).toEqual([{ line: 11, message: NOT("inputs.Ticket", `${shape} ${LIST}`) }]);
    expect(await problems(using("{{ inputs.ticket-.x }}"))).toHaveLength(1);
  });

  it("is reported once for each different reference in a step", async () => {
    const found = await problems(using("{{ inputs.a }} {{ inputs.a }} {{ inputs.b }}"));
    expect(found.map((problem) => problem.message)).toEqual([
      NOT("inputs.a", `The workflow has no input "a". ${LIST}`),
      NOT("inputs.b", `The workflow has no input "b". ${LIST}`),
    ]);
  });

  it("says so when the workflow declares no inputs at all", async () => {
    const none = edit(/inputs:\n(?: {2}.*\n)+/.exec(BASE)![0], "");
    expect(await problems(edit("Look at the alert and the environment.", "Look at {{ inputs.ticket }}.", none))).toEqual([
      { line: 7, message: NOT("inputs.ticket", `The workflow has no input "ticket". This workflow has no inputs: declare them in inputs:.`) },
    ]);
  });

  it("is not a way to name a step: a step may still not be called inputs", async () => {
    expect(await problems(edit("- id: look", "- id: inputs"))).toEqual([{ line: 8, message: `"inputs" is a reserved name; pick another step id.` }]);
  });

  it("in a text that is only the reference's own braces is left to the prompt's warning", async () => {
    await record(using("{{ inputs }} and {{ }}"));
  });
});
