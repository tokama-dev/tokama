// What the `ai_clis` query answers: each AI CLI Tokama knows, with its state on this machine and
// what Tokama runs. Plain data and no secrets: argument words with placeholders (`{model}`,
// `{role}`), and environment variable names, never values.
import { z } from "zod";
import { EXTRA_ENV_NAME, MAX_EXTRA_ENV, MAX_EXTRA_ENV_VALUE } from "../process/env.js";
import { AiCliIdSchema } from "./ids.js";

const text = z.string().min(1).max(500);
// One word can be a whole setting: Codex CLI's list of closed paths is one `-c` value.
const words = z.array(z.string().min(1).max(4000)).max(50);

/**
 * How far the CLI can run agents. `needs_fix`: installed and logged in, but it cannot run what Tokama asks
 * (too old, or its sandbox does not work here): `message` says what to fix. `not_checked`: this engine runs
 * no health checks (sample mode).
 */
export const AiCliStateSchema = z.enum(["ready", "needs_fix", "not_installed", "not_logged_in", "no_answer", "not_checked"]);

/** What a model name may be when Tokama writes it into an agent file or lists it: one word of letters, digits and `. _ - : / @ +`, starting with a letter or digit. */
export const SAFE_MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]*$/;

/**
 * One extra variable an AI CLI's agents get, as the person sets it: a name, and a typed value. Without
 * a value, Tokama's own environment gives it at each launch. The engine refuses names that never
 * reach an agent (`refusedEnvName`).
 */
export const AiCliEnvVarSchema = z.strictObject({
  name: z.string().regex(EXTRA_ENV_NAME),
  value: z.string().max(MAX_EXTRA_ENV_VALUE).regex(/^[^\0]*$/).optional(),
});

/** What the page lists of one extra variable. A typed value never leaves the engine: it may hold a password. */
export const AiCliEnvRowSchema = z.strictObject({
  name: z.string().regex(EXTRA_ENV_NAME),
  /** The person typed a value; otherwise the engine's own environment gives it. */
  typed: z.boolean(),
  /** A value exists now, so agents get the variable: always true when typed. */
  set: z.boolean(),
});

/** A model an agent can name on a CLI. */
export const AiCliModelSchema = z.strictObject({
  /** What goes in an agent file's `model:` line. */
  id: z.string().min(1).max(100),
  /** The name people see; absent: the id is the name. */
  label: z.string().min(1).max(100).optional(),
});

/** What a built-in agent's job asks of its model: `strong` for planning and review, `standard` for building and answering, `light` for small helper tasks. */
export const ModelTierSchema = z.enum(["strong", "standard", "light"]);

/** The model each tier means on one CLI. A tier the CLI has no model for is left out. */
export const AiCliTiersSchema = z.strictObject({
  strong: z.string().min(1).max(100).optional(),
  standard: z.string().min(1).max(100).optional(),
  light: z.string().min(1).max(100).optional(),
});

const base = { cliId: AiCliIdSchema, name: text, description: text };

export const AiCliSchema = z.discriminatedUnion("supported", [
  /** Listed so the page names it; Tokama cannot run it yet. */
  z.strictObject({ supported: z.literal(false), ...base }),
  z.strictObject({
    supported: z.literal(true),
    ...base,
    state: AiCliStateSchema,
    version: text.optional(),
    /** The file that runs, on the PATH a call gets; absent when not found. */
    path: z.string().min(1).max(4096).optional(),
    /** What is wrong, in plain words: why the CLI cannot run agents, or which steps it cannot run. */
    message: z.string().min(1).max(1000).optional(),
    /** What to type in a terminal to sign in. */
    loginCommand: text,
    command: text,
    headlessArgs: words,
    modelArgs: words,
    /** For a read-only step; steps that edit, run commands or use the web add to it. */
    permissionArgs: words,
    /** Where the step's prompt goes. */
    promptVia: z.enum(["stdin", "argument"]),
    /** The agent's role, as arguments. */
    roleArgs: words,
    /** What continues an earlier session, with `{session}` for its id; empty when the CLI keeps no session to continue. */
    resumeArgs: words,
    /** Names of the environment variables the CLI gets. */
    envNames: z.array(z.string().min(1).max(100)).max(50),
    /** The extra variables the person set for this CLI's agents, in the order set; passed on top of `envNames`. */
    extraEnv: z.array(AiCliEnvRowSchema).max(MAX_EXTRA_ENV),
    /** The models an agent can pick on this CLI, best first. Empty when `modelsProblem` is set. */
    models: z.array(AiCliModelSchema).max(100),
    /** The model to offer first; absent when there are no models. */
    defaultModel: z.string().min(1).max(100).optional(),
    /** The model of each tier, from `models`. Empty when there are no models. */
    tiers: AiCliTiersSchema,
    /** Why the list could not be read, in plain words. An agent file may still name any model. */
    modelsProblem: z.string().min(1).max(500).optional(),
    /** The person's switch "Use my own setup": whether the agents load the CLI's own settings, instruction file, hooks, skills and MCP servers. Off by default: only the repo's own setup. */
    ownSetup: z.boolean(),
    /**
     * What the own setup adds to an agent call, in input tokens over all its turns, as the average
     * difference between recent calls of the same agent on this CLI that ran with and without it;
     * absent when the records are too few to tell.
     */
    ownSetupTokens: z.int().positive().optional(),
    /** What the CLI reads of the person's own setup, as paths with `~`. */
    ownSetupPaths: z.array(z.string().min(1).max(300)).max(20),
    /** Names of the agents that run on this CLI. */
    usedBy: z.array(z.string().min(1).max(100)).max(200),
  }),
]);

export const AiCliListSchema = z.strictObject({ clis: z.array(AiCliSchema).max(10) });

export type AiCliEnvVar = z.output<typeof AiCliEnvVarSchema>;
export type AiCliEnvRow = z.output<typeof AiCliEnvRowSchema>;
export type AiCliModel = z.output<typeof AiCliModelSchema>;
export type ModelTier = z.output<typeof ModelTierSchema>;
export type AiCliTiers = z.output<typeof AiCliTiersSchema>;
export type AiCliState = z.output<typeof AiCliStateSchema>;
export type AiCli = z.output<typeof AiCliSchema>;
export type AiCliList = z.output<typeof AiCliListSchema>;
