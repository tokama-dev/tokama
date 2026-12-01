// What the person chose per AI CLI, kept in `ai-cli-settings.json` in Tokama's home: the switch
// "Use my own setup" (off unless the file says on) and the extra environment variables the CLI's
// agents get. Each choice is saved at once and read at each agent call, so it counts from the next
// step on. Without a file (sample mode) the choices live in memory.
import { type AiCliEnvVar, AiCliEnvVarSchema, type AiCliId, AiCliIdSchema, err, MAX_EXTRA_ENV, ok, readTextFile, refusedEnvName, replaceTextSync, type Result } from "@tokama/core";

export const AI_CLI_SETTINGS_FILE = "ai-cli-settings.json";
// Room for every CLI's full list of the longest values, with the file's own text.
const MAX_BYTES = 256 * 1024;

/** The file's format: it lists the CLIs whose own setup is ON. */
const FORMAT = 2;

interface State {
  /** The CLIs whose own setup is switched on. */
  readonly on: ReadonlySet<AiCliId>;
  /** The extra variables per CLI; a CLI without any is absent. */
  readonly env: ReadonlyMap<AiCliId, readonly AiCliEnvVar[]>;
}

const EMPTY: State = { on: new Set(), env: new Map() };

/** The choices a file keeps; a CLI id or an entry that does not fit is left out, never the whole file. */
const parse = (text: string): State | undefined => {
  try {
    const data: unknown = JSON.parse(text);
    if (typeof data !== "object" || data === null) return undefined;
    const format = (data as { format?: unknown }).format;
    // Format 1 listed the switches that were off and the default was on: its switches count as never set, so off. Its variables stay.
    if (format !== 1 && format !== FORMAT) return undefined;
    const { ownSetup, env } = data as { ownSetup?: unknown; env?: unknown };
    const on = new Set<AiCliId>();
    if (format === FORMAT && typeof ownSetup === "object" && ownSetup !== null) {
      for (const [key, value] of Object.entries(ownSetup)) {
        const id = AiCliIdSchema.safeParse(key);
        if (id.success && value === true) on.add(id.data);
      }
    }
    const vars = new Map<AiCliId, readonly AiCliEnvVar[]>();
    if (typeof env === "object" && env !== null && !Array.isArray(env)) {
      for (const [key, list] of Object.entries(env)) {
        const id = AiCliIdSchema.safeParse(key);
        if (!id.success || !Array.isArray(list)) continue;
        // A name the command refuses, or a second entry of one name, is left out: the page lists only what an agent can get.
        const seen = new Set<string>();
        const kept = list.flatMap((entry: unknown) => {
          const parsed = AiCliEnvVarSchema.safeParse(entry);
          if (!parsed.success || refusedEnvName(parsed.data.name) !== undefined || seen.has(parsed.data.name)) return [];
          seen.add(parsed.data.name);
          return [parsed.data];
        });
        if (kept.length > 0) vars.set(id.data, kept.slice(0, MAX_EXTRA_ENV));
      }
    }
    return { on, env: vars };
  } catch {
    return undefined;
  }
};

export class AiCliSettings {
  private constructor(
    private readonly file: string | undefined,
    private state: State,
  ) {}

  /**
   * Reads the file. A missing file means every switch is off and no extra variable is set; a file
   * that does not load is logged and counts as missing until the next change writes it again.
   */
  static async open(file: string | undefined, log: (message: string) => void): Promise<AiCliSettings> {
    if (file === undefined) return new AiCliSettings(undefined, EMPTY);
    const read = await readTextFile(file, { maxBytes: MAX_BYTES });
    if (!read.ok) {
      if (read.error.reason !== "not_found") log(`the AI CLI settings do not load (${read.error.message}); every switch is off and no extra variable is set until one is changed`);
      return new AiCliSettings(file, EMPTY);
    }
    const state = parse(read.value);
    if (state === undefined) log("the AI CLI settings do not load (not a settings file of this version); every switch is off and no extra variable is set until one is changed");
    return new AiCliSettings(file, state ?? EMPTY);
  }

  /** Whether the agents of the CLI load the person's own setup. */
  ownSetup(cliId: AiCliId): boolean {
    return this.state.on.has(cliId);
  }

  /** The extra variables the CLI's agents get, as the person set them, in order. */
  extraEnv(cliId: AiCliId): readonly AiCliEnvVar[] {
    return this.state.env.get(cliId) ?? [];
  }

  /** Sets and saves the switch. When the file cannot be written the value stays as it was. */
  setOwnSetup(cliId: AiCliId, value: boolean): Result<void, string> {
    const on = new Set(this.state.on);
    if (value) on.add(cliId);
    else on.delete(cliId);
    return this.change({ on, env: this.state.env });
  }

  /** Replaces and saves the CLI's extra variables. When the file cannot be written the list stays as it was. */
  setExtraEnv(cliId: AiCliId, vars: readonly AiCliEnvVar[]): Result<void, string> {
    const env = new Map(this.state.env);
    if (vars.length === 0) env.delete(cliId);
    else env.set(cliId, vars);
    return this.change({ on: this.state.on, env });
  }

  /** Writes the whole state: a setting never drops another. */
  private change(next: State): Result<void, string> {
    if (this.file !== undefined) {
      const ownSetup = Object.fromEntries(AiCliIdSchema.options.filter((id) => next.on.has(id)).map((id) => [id, true]));
      const env = Object.fromEntries(AiCliIdSchema.options.flatMap((id) => (next.env.has(id) ? [[id, next.env.get(id)]] : [])));
      const text = `${JSON.stringify({ format: FORMAT, ownSetup, ...(Object.keys(env).length > 0 && { env }) }, null, 2)}\n`;
      // A file the next start refuses to read would drop every setting: never write one.
      if (Buffer.byteLength(text) > MAX_BYTES) return err("the settings would be too large; shorten the values");
      const written = replaceTextSync(this.file, text);
      if (!written.ok) return err(written.error.message);
    }
    this.state = next;
    return ok(undefined);
  }
}
