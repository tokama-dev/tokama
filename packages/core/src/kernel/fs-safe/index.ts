// kernel/fs-safe: read files that agents or repos may have written (transcripts, evidence,
// workflows, prompt files) without following a planted symlink, hanging on a FIFO or loading a
// huge file; and append to or replace Tokama's own files with the same guards.
export {
  isInside,
  isThere,
  listFiles,
  listFolders,
  readJsonFile,
  readLinesFrom,
  readTextFile,
  readTextFileInside,
  readTextHead,
  readTextTail,
  type ReadFailure,
  type ReadFailureReason,
  type ReadLinesOptions,
  type ReadLinesResult,
  type ReadTextOptions,
  type TextTail,
} from "./read.js";
export { appendTextSync, replaceTextSync, type WriteFailure, type WriteFailureReason } from "./write.js";
