import { expect, test } from "bun:test";

test("deliberate failure for the CI proof", () => {
  expect(1 + 1).toBe(3);
});
