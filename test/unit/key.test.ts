import { expect, test } from "bun:test";
import { parseKey } from "../../src/connection/key.ts";

test("a copied line end or surrounding space is removed", () => {
  expect(parseKey(" sk-1234567890\r\n")).toBe("sk-1234567890");
});

test.each([
  ["", "No API key"],
  [" \n", "No API key"],
  ["sk-1234\n567890", "line break"],
  ["sk-1234 567890", "line break"],
  // What OMP makes of a pasted line feed.
  ["sk-1234567890\x1b[13;5u", "line break"],
  ["sk-12345\u00e967890", "another character"],
  ["!printenv SECRET", "line break"],
  ["!whoami", "command"],
  ["N/A", "N/A"],
])("refuses %j", (input, reason) => {
  expect(() => parseKey(input)).toThrow(reason);
});

test("a key that is the name of an environment variable is refused, because OMP would send its value", () => {
  process.env.UNIT_TEST_VARIABLE = "value";
  try {
    expect(() => parseKey("UNIT_TEST_VARIABLE")).toThrow("environment variable");
    expect(parseKey("UNIT_TEST_OTHER")).toBe("UNIT_TEST_OTHER");
  } finally {
    delete process.env.UNIT_TEST_VARIABLE;
  }
});
