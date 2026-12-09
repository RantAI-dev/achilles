import { expect, test } from "bun:test";

test("deliberate contract failure for the CI proof", () => {
  expect("contract").toBe("broken");
});
