import { SHARING_DIALOG_V1 } from "@tokama/core";
import { expect, it } from "vitest";
import { QUESTION } from "./words.js";

it("repeats the pinned text of the list the user agrees to, word for word", () => {
  expect(QUESTION).toEqual(SHARING_DIALOG_V1);
});
