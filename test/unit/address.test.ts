import { expect, test } from "bun:test";
import { addressCandidates, parseAddress } from "../../src/connection/address.ts";

test.each([
  ["http://127.0.0.1:8317", "http://127.0.0.1:8317"],
  ["  https://Example.com/Team/ ", "https://example.com/Team"],
  ["http://host:8317/team/v1///", "http://host:8317/team/v1"],
  ["HTTP://host", "http://host"],
  ["http://[::1]:8317", "http://[::1]:8317"],
])("accepts %j", (input, root) => {
  expect(parseAddress(input)).toBe(root);
});

test.each([
  ["127.0.0.1:8317", "starts with http"],
  ["localhost:8317", "starts with http"],
  ["ftp://host", "starts with http"],
  ["http:host", "starts with http"],
  ["http:///path", "starts with http"],
  ["http://ho st", "starts with http"],
  ["http://host/a\nb", "starts with http"],
  ["http://host:99999", "starts with http"],
  ["http://user:secret@host", "user name or password"],
  ["http://host/?a=1", "?"],
  ["http://host/?", "?"],
  ["http://host/#part", "#"],
])("refuses %j", (input, reason) => {
  expect(() => parseAddress(input)).toThrow(reason);
});

const CURRENT = "http://current:8317";

test("an empty answer means the current address, and only that one is tried", () => {
  expect(addressCandidates("", CURRENT)).toEqual([CURRENT]);
  expect(addressCandidates("  ", "http://host/team/v1")).toEqual(["http://host/team/v1"]);
});

test("a new address with /v1 at the end is tried without it first", () => {
  expect(addressCandidates("http://host/v1/", CURRENT)).toEqual(["http://host", "http://host/v1"]);
  expect(addressCandidates("http://host/team/v1", CURRENT)).toEqual([
    "http://host/team",
    "http://host/team/v1",
  ]);
});

test("any other new address is tried as it is", () => {
  expect(addressCandidates("http://host/v1beta", CURRENT)).toEqual(["http://host/v1beta"]);
  expect(addressCandidates("http://host/apiv1", CURRENT)).toEqual(["http://host/apiv1"]);
});

test("typing the current address again does not make it a new one", () => {
  expect(addressCandidates("http://host/v1/", "http://host/v1")).toEqual(["http://host/v1"]);
});
