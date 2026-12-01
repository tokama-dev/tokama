// Settings > AI CLIs: the extra environment variables the CLI's agents get, on top of the engine's
// default list. A name each, with a typed value or, without one, the value of Tokama's own
// environment at each launch. Each change is one command, saved at once; the engine never sends a
// typed value back, so a row says "value set" and offers Remove, and Add with the same name
// replaces the value. Engine text is rendered as React text only, never as HTML.
import type { AiCli, AiCliEnvRow } from "@tokama/core";
import { type FormEvent, useState } from "react";
import type { TokamaBridge } from "../../shared/bridge.js";
import { Button } from "../ui/Button.js";
import { StatusMark } from "../ui/status.js";

const TEXT = {
  title: "Extra variables for agents",
  hint: "Set on this machine for every workflow, with or without a repo. Without a value, Tokama passes the variable from its own environment at each launch. A typed value is kept in plain text in Tokama's home folder and is not shown again; a leading ~ is your home folder.",
  example: "For example AZURE_CONFIG_DIR=~/.azure-reader gives investigations a Reader-only login. Tokama's own variables (TOKAMA_*) and the engine's are never passed. A step's details list the names it got, never the values. NODE_OPTIONS, LD_* and DYLD_* also change the AI CLI itself, not only its commands, and a relative path in them resolves inside the step's worktree.",
  keepValue: (name: string) => `${name} already has a value. Type a new value to replace it, or remove it first.`,
  blankValue: "A value of only spaces is not accepted. Leave the value empty to take the variable from Tokama's environment.",
  list: "Extra environment variables",
  none: "None. Agents get only the variables above.",
  typed: "value set",
  fromEnv: "from Tokama's environment",
  notSet: "not set in Tokama's environment: nothing is passed",
  name: "Variable name",
  value: "Value (optional)",
  namePlaceholder: "AZURE_CONFIG_DIR",
  valuePlaceholder: "~/.azure-reader",
  add: "Add",
  remove: (name: string) => `Remove ${name}`,
  failed: "Could not save that.",
} as const;

const stateWords = (row: AiCliEnvRow): string => (row.typed ? TEXT.typed : row.set ? TEXT.fromEnv : TEXT.notSet);

export function AiCliExtraEnv({ bridge, cli }: { readonly bridge: TokamaBridge; readonly cli: Extract<AiCli, { supported: true }> }) {
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<string | undefined>(undefined);

  const send = async (change: { readonly set: { readonly name: string; readonly value?: string } } | { readonly remove: string }): Promise<boolean> => {
    setPending(true);
    setProblem(undefined);
    const reply = await bridge.command({ type: "set_ai_cli_env", cliId: cli.cliId, ...change }).catch((error: unknown) => ({ ok: false as const, error: { code: "bridge_error", message: String(error) } }));
    setPending(false);
    if (!reply.ok) setProblem(reply.error.message);
    return reply.ok;
  };

  const add = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = name.trim();
    if (trimmed === "") return;
    if (value !== "" && value.trim() === "") {
      setProblem(TEXT.blankValue);
      return;
    }
    // Adding a typed name again with no value would turn it into a name-only entry and lose the value.
    if (value === "" && cli.extraEnv.some((row) => row.name === trimmed && row.typed)) {
      setProblem(TEXT.keepValue(trimmed));
      return;
    }
    const typedValue = value === "" ? undefined : value;
    if (await send({ set: { name: trimmed, ...(typedValue !== undefined && { value: typedValue }) } })) {
      setName("");
      setValue("");
    }
  };

  return (
    <div className="ai-cli-extra">
      <h4 className="ai-cli-extra-title">{TEXT.title}</h4>
      <p className="ai-cli-extra-hint">{TEXT.hint}</p>
      <p className="ai-cli-extra-hint">{TEXT.example}</p>
      {cli.extraEnv.length === 0 ? (
        <p className="ai-cli-extra-none">{TEXT.none}</p>
      ) : (
        <ul className="ai-cli-extra-list" aria-label={TEXT.list}>
          {cli.extraEnv.map((row) => (
            <li key={row.name}>
              <span className="mono ai-cli-extra-name">{row.name}</span>
              <span className="ai-cli-extra-state" data-tone={row.set ? undefined : "warn"}>
                {!row.set && <span aria-hidden="true">! </span>}
                {stateWords(row)}
              </span>
              <Button variant="quiet" disabled={pending} aria-label={TEXT.remove(row.name)} onClick={() => void send({ remove: row.name })}>
                Remove
              </Button>
            </li>
          ))}
        </ul>
      )}
      <form className="ai-cli-extra-add" onSubmit={(event) => void add(event)}>
        <input type="text" className="ai-cli-extra-input mono" aria-label={TEXT.name} placeholder={TEXT.namePlaceholder} autoComplete="off" spellCheck={false} value={name} onChange={(event) => setName(event.target.value)} />
        <input type="text" className="ai-cli-extra-input mono" aria-label={TEXT.value} placeholder={TEXT.valuePlaceholder} autoComplete="off" spellCheck={false} value={value} onChange={(event) => setValue(event.target.value)} />
        <Button type="submit" disabled={pending || name.trim() === ""}>
          {TEXT.add}
        </Button>
      </form>
      {problem !== undefined && (
        <p className="ai-cli-setup-failed" role="alert">
          <StatusMark status="failed" /> {TEXT.failed} {problem}
        </p>
      )}
    </div>
  );
}
