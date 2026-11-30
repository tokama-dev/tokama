// What the person chose per AI CLI, kept in `ai-cli-settings.json` in Tokama's home: for now the
// switch "Use my own setup" (on unless the file says off). The choice is saved at once and read at
// each agent call, so it counts from the next step on. Without a file (sample mode) it lives in memory.
import { type AiCliId, AiCliIdSchema, err, ok, readTextFile, replaceTextSync, type Result } from "@tokama/core";

export const AI_CLI_SETTINGS_FILE = "ai-cli-settings.json";
const MAX_BYTES = 16 * 1024;

/** The CLIs whose own setup is switched off, as the file keeps them. */
const parse = (text: string): Set<AiCliId> | undefined => {
  try {
    const data: unknown = JSON.parse(text);
    if (typeof data !== "object" || data === null || (data as { format?: unknown }).format !== 1) return undefined;
    const own = (data as { ownSetup?: unknown }).ownSetup;
    if (typeof own !== "object" || own === null) return new Set();
    const off = new Set<AiCliId>();
    for (const [key, value] of Object.entries(own)) {
      const id = AiCliIdSchema.safeParse(key);
      if (id.success && value === false) off.add(id.data);
    }
    return off;
  } catch {
    return undefined;
  }
};

export class AiCliSettings {
  private constructor(
    private readonly file: string | undefined,
    private off: Set<AiCliId>,
  ) {}

  /**
   * Reads the file. A missing file means every switch is on; a file that does not load is logged
   * and counts as missing until the next change writes it again.
   */
  static async open(file: string | undefined, log: (message: string) => void): Promise<AiCliSettings> {
    if (file === undefined) return new AiCliSettings(undefined, new Set());
    const read = await readTextFile(file, { maxBytes: MAX_BYTES });
    if (!read.ok) {
      if (read.error.reason !== "not_found") log(`the AI CLI settings do not load (${read.error.message}); every switch is on until one is changed`);
      return new AiCliSettings(file, new Set());
    }
    const off = parse(read.value);
    if (off === undefined) log("the AI CLI settings do not load (not a settings file of this version); every switch is on until one is changed");
    return new AiCliSettings(file, off ?? new Set());
  }

  /** Whether the agents of the CLI load the person's own setup. */
  ownSetup(cliId: AiCliId): boolean {
    return !this.off.has(cliId);
  }

  /** Sets and saves the switch. When the file cannot be written the value stays as it was. */
  setOwnSetup(cliId: AiCliId, value: boolean): Result<void, string> {
    const next = new Set(this.off);
    if (value) next.delete(cliId);
    else next.add(cliId);
    if (this.file !== undefined) {
      const ownSetup = Object.fromEntries(AiCliIdSchema.options.filter((id) => next.has(id)).map((id) => [id, false]));
      const written = replaceTextSync(this.file, `${JSON.stringify({ format: 1, ownSetup }, null, 2)}\n`);
      if (!written.ok) return err(written.error.message);
    }
    this.off = next;
    return ok(undefined);
  }
}
