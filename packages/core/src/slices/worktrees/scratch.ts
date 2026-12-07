// The work folder of an item that has no repo to edit: an empty folder of its own, `<root>/<item id>`,
// where `root` is the Tokama home folder with `-scratch` added (beside it, not inside it, because
// agents may not read or edit inside the home folder). It is not a git repo: nothing is ever
// committed from it. Tokama makes it at Start, keeps it until Discard, and never follows a link
// that stands in its place.
import { chmod, lstat, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { errnoCode } from "../../kernel/errno/index.js";
import { err, ok, type Result } from "../../kernel/result/index.js";
import { ItemIdSchema, type ItemId } from "../../kernel/schemas/index.js";

export type ScratchErrorReason = "bad_id" | "not_a_folder" | "link" | "io_error";

export interface ScratchError {
  readonly reason: ScratchErrorReason;
  readonly message: string;
}

/** The folder of `itemId` under `root`. The id is checked: it is made of lower-case words and digits only, so it cannot point out of `root`. */
export function scratchPath(root: string, itemId: ItemId): string {
  return join(root, ItemIdSchema.parse(itemId));
}

const fail = (reason: ScratchErrorReason, message: string): Result<never, ScratchError> => err({ reason, message });

/** Makes `path` a folder only its owner can use; false when something that is not a real folder stands there. */
async function privateFolder(path: string): Promise<Result<"made" | "there", ScratchError>> {
  try {
    await mkdir(path, { mode: 0o700 });
    return ok("made");
  } catch (error) {
    if (errnoCode(error) !== "EEXIST") return fail("io_error", `cannot make the folder: ${errnoCode(error) ?? "unknown error"}`);
  }
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink()) return fail("link", "a link stands where the folder should be");
    if (!info.isDirectory()) return fail("not_a_folder", "a file stands where the folder should be");
    if ((info.mode & 0o777) !== 0o700) await chmod(path, 0o700);
    return ok("there");
  } catch (error) {
    return fail("io_error", `cannot read the folder: ${errnoCode(error) ?? "unknown error"}`);
  }
}

/**
 * Makes the item's scratch folder, and `root` first when it is not there; both are mode 0700. A
 * folder that is already there (a start that crashed after making it) is reused only when it is a
 * real folder: a link or a file in its place is refused, and nothing is written through it.
 */
export async function createScratchFolder(root: string, itemId: ItemId): Promise<Result<string, ScratchError>> {
  if (!ItemIdSchema.safeParse(itemId).success) return fail("bad_id", "the item id is not valid");
  const base = await privateFolder(root);
  if (!base.ok) return fail(base.error.reason, `The scratch folder root: ${base.error.message}.`);
  const path = scratchPath(root, itemId);
  const made = await privateFolder(path);
  return made.ok ? ok(path) : fail(made.error.reason, `The item's scratch folder: ${made.error.message}.`);
}

/** Removes the item's scratch folder with everything in it. A folder that is gone is done; a link in its place is left alone and refused. */
export async function removeScratchFolder(root: string, itemId: ItemId): Promise<Result<null, ScratchError>> {
  if (!ItemIdSchema.safeParse(itemId).success) return fail("bad_id", "the item id is not valid");
  const path = scratchPath(root, itemId);
  try {
    // A link in the place of the root would send the removal to its target.
    const base = await lstat(root);
    if (base.isSymbolicLink()) return fail("link", "a link stands where the scratch folder root should be, so nothing was removed");
    const info = await lstat(path);
    if (info.isSymbolicLink()) return fail("link", "a link stands where the scratch folder should be, so nothing was removed");
    if (!info.isDirectory()) return fail("not_a_folder", "a file stands where the scratch folder should be, so nothing was removed");
    await rm(path, { recursive: true, force: true });
    return ok(null);
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return ok(null);
    return fail("io_error", `cannot remove the scratch folder: ${errnoCode(error) ?? "unknown error"}`);
  }
}

/** Whether the item's scratch folder is there. */
export async function scratchExists(root: string, itemId: ItemId): Promise<boolean> {
  try {
    return (await lstat(scratchPath(root, itemId))).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The folder that holds the scratch folders: the Tokama home folder with `-scratch` added. It
 * stands beside the home folder, so the closed home folder never covers it.
 */
export function scratchRootOf(tokamaHome: string): string {
  return `${tokamaHome.replace(/[\\/]+$/, "")}-scratch`;
}
