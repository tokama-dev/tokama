// The one text form of diagnostics entries: what the Diagnostics page shows as "exactly what is
// sent", what Save as file writes and what a send posts (before gzip). A batch is a header (its
// ids, the machine facts and AI tools, once) and the entries' texts as they are, so each entry's
// text is a verbatim slice of the body and nothing is added but that wrapper.
import { DIAGNOSTICS_SCHEMA_VERSION, type DiagnosticCli, type DiagnosticEntry, type MachineFacts } from "../../kernel/schemas/index.js";

/** One entry as indented JSON, in the field order of its schema. */
export const entryText = (entry: DiagnosticEntry): string => JSON.stringify(entry, null, 2);

/** The entries of Save as file: `{"entries": [...]}` with the entries' texts, at least one. */
export const diagnosticsBody = (texts: readonly string[]): string => `{"entries": [\n${texts.join(",\n")}\n]}\n`;

interface BatchFacts {
  readonly batchId: string;
  readonly sentAt: number;
  readonly machine: MachineFacts;
  readonly clis: readonly DiagnosticCli[];
}

/** The header of a batch: `shared` carries the support id and the list version agreed to, `manual` no id at all. */
export type BatchHeader =
  | (BatchFacts & { readonly mode: "shared"; readonly supportId: string; readonly consentVersion: number })
  | (BatchFacts & { readonly mode: "manual" });

/** The body of a send: the header, then the entry texts made by `entryText`; at least one. It fits `EventsBatchSchema`. */
export function eventsBatchText(header: BatchHeader, texts: readonly string[]): string {
  const ids: [string, unknown][] = header.mode === "shared" ? [["supportId", header.supportId], ["consentVersion", header.consentVersion]] : [];
  const fields: [string, unknown][] = [["schemaVersion", DIAGNOSTICS_SCHEMA_VERSION],["batchId", header.batchId], ["sentAt", header.sentAt], ["mode", header.mode], ...ids, ["machine", header.machine], ["clis", header.clis]];
  const lines = fields.map(([key, value]) => `${JSON.stringify(key)}: ${JSON.stringify(value)}`);
  return `{${lines.join(",\n")},\n"events": [\n${texts.join(",\n")}\n]}\n`;
}

/** What one entry adds to a body, in bytes: its text and the separator. */
export const entryBodyBytes = (entry: DiagnosticEntry): number => Buffer.byteLength(entryText(entry)) + 2;

/** The most a body adds beyond the sum of `entryBodyBytes`: a batch header with the largest machine facts and AI tool list, less the last separator. */
export const BODY_OVERHEAD_BYTES = 1024;
