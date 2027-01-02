import { expect, test } from "bun:test";
import { compareHostList } from "../../src/catalog/host-list.ts";
import { useEmptyProfile } from "./support.ts";

const profile = useEmptyProfile();
const RESPONSES = "openai-responses";
const CHAT = "openai-completions";

const matches = (offered: object[], rows: Record<string, string>) =>
  compareHostList(
    { getProviderModels: () => offered.map((model) => ({ api: RESPONSES, ...model })) } as never,
    Object.fromEntries(
      Object.entries(rows).map(([id, api]) => [id, { api, websockets: false, grammarTools: false }]),
    ),
  ) !== undefined;

test.each([
  ["the same models", [{ id: "a" }, { id: "b" }], { b: RESPONSES, a: RESPONSES }, true],
  ["no models at all", [], {}, true],
  ["a model that OMP does not offer", [{ id: "a" }], { a: RESPONSES, b: RESPONSES }, false],
  ["a model that is gone", [{ id: "a" }, { id: "b" }], { a: RESPONSES }, false],
  ["another protocol", [{ id: "a" }], { a: CHAT }, false],
  ["another case", [{ id: "a" }], { A: RESPONSES }, false],
  ["the name of an object method", [{ id: "constructor" }], {}, false],
] as const)("%s", (_name, offered, rows, expected) => {
  expect(matches([...offered], rows)).toBe(expected);
});

const MERGED = { id: "x", thinking: { effortRouting: { off: "x", low: "x-thinking", high: "x-thinking" } } };

test("a merged pair stands for both real models", () => {
  expect(matches([MERGED], { x: RESPONSES, "x-thinking": RESPONSES })).toBe(true);
  expect(matches([MERGED], { x: RESPONSES })).toBe(false);
  expect(matches([{ id: "x" }], { x: RESPONSES, "x-thinking": RESPONSES })).toBe(false);
  expect(matches([{ id: "x", requestModelId: "real" }], { real: RESPONSES })).toBe(true);
});

test("a protocol that the user replaced is not a difference, because no refresh can remove it", () => {
  const override = (key: string, change: object) =>
    profile.write("models.yml", { providers: { cliproxyapi: { modelOverrides: { [key]: change } } } });
  const offered = [{ id: "team/a", api: CHAT }, { id: "b" }];
  const rows = { "team/a": RESPONSES, b: RESPONSES };
  expect(matches(offered, rows)).toBe(false);
  override("team/*", { contextWindow: 1000 });
  expect(matches(offered, rows)).toBe(false);
  override("other/*", { api: CHAT });
  expect(matches(offered, rows)).toBe(false);
  override("team/*", { api: CHAT });
  expect(matches(offered, rows)).toBe(true);
  expect(matches(offered, { b: RESPONSES })).toBe(false);
});

test.each([
  ["x", true],
  ["x-thinking", true],
  ["*", true],
  ["*x*", true],
  ["*-thinking", false],
  ["X", false],
  ["y*", false],
])("the hidden half of a pair is not missed if the user replaced its levels for %j: %p", (key, expected) => {
  const override = (change: object) =>
    profile.write("models.yml", { providers: { cliproxyapi: { modelOverrides: { [key]: change } } } });
  const pair = { x: RESPONSES, "x-thinking": RESPONSES };
  override({ thinking: { mode: "effort", efforts: ["low"] } });
  expect(matches([{ id: "x" }], pair)).toBe(expected);
  // Only for such a pair, and only while the first half is still offered with the same protocol.
  expect(matches([{ id: "x" }], { x: RESPONSES, other: RESPONSES })).toBe(false);
  expect(matches([], pair)).toBe(false);
  expect(matches([{ id: "x" }], { x: RESPONSES, "x-thinking": CHAT })).toBe(false);
  override({ contextWindow: 1000 });
  expect(matches([{ id: "x" }], pair)).toBe(false);
});
