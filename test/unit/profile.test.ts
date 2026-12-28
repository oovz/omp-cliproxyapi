import { expect, test } from "bun:test";
import { createBinding } from "../../src/profile/binding.ts";
import { readConfig, updateConfig } from "../../src/profile/config.ts";
import { providerConflict } from "../../src/profile/models-file.ts";
import { CONFIG, KEY, useEmptyProfile } from "./support.ts";

const profile = useEmptyProfile();

test("a profile without a settings file has the defaults and gets no file from reading", () => {
  expect(readConfig()).toEqual({
    baseUrl: "http://127.0.0.1:8317",
    routeByModelFamily: false,
    binding: undefined,
  });
  expect(profile.read(CONFIG)).toBeUndefined();
});

test("a new file has exactly the documented fields and does not contain the key", async () => {
  const baseUrl = "http://host/team";
  await updateConfig({ baseUrl, binding: createBinding(baseUrl, KEY) });
  expect(profile.json(CONFIG)).toEqual({
    baseUrl,
    routeByModelFamily: false,
    binding: { salt: expect.any(String), digest: expect.any(String) },
  });
  expect(profile.read(CONFIG)).not.toContain(KEY);
});

test("a change keeps unknown fields and can be taken back exactly", async () => {
  const before = '{ "future": { "a": [1] },\n  "routeByModelFamily": true }';
  profile.write(CONFIG, before);
  const restore = await updateConfig({ baseUrl: "http://host" });
  expect(profile.json(CONFIG)).toEqual({
    baseUrl: "http://host",
    routeByModelFamily: true,
    future: { a: [1] },
  });
  await restore();
  expect(profile.read(CONFIG)).toBe(before);
});

test("taking back the first change removes the file", async () => {
  await (await updateConfig({ baseUrl: "http://host" }))();
  expect(profile.read(CONFIG)).toBeUndefined();
});

test.each([
  "{ not json",
  "[]",
  "null",
  '{ "baseUrl": 1 }',
  '{ "baseUrl": "host" }',
  '{ "routeByModelFamily": "yes" }',
  '{ "binding": { "salt": "a" } }',
])("a damaged file is reported by name and left as it is: %s", async (content) => {
  profile.write(CONFIG, content);
  expect(() => readConfig()).toThrow(profile.path(CONFIG));
  if (!content.startsWith('{ "'))
    await expect(updateConfig({ baseUrl: "http://host" })).rejects.toThrow("damaged");
  expect(profile.read(CONFIG)).toBe(content);
});

const entry = (fields: string) => `providers:\n  cliproxyapi:\n    ${fields}\n`;

test.each([
  ["discovery", entry("discovery: { type: ollama }")],
  ["apiKey", entry("apiKey: something")],
  ["models", entry("models: []")],
  ["modelOverrides and something else", entry("modelOverrides: {}\n    baseUrl: http://host")],
  ["a syntax error", "providers: {"],
  ["something other than fields", "providers: [cliproxyapi]"],
])("models.yml with %s rules the extension out and names the file", (_name, content) => {
  profile.write("models.yml", content);
  expect(providerConflict()).toContain(profile.path("models.yml"));
});

test.each([
  ["only modelOverrides", entry('modelOverrides: { "*": { contextWindow: 1000 } }')],
  ["other providers", "providers:\n  other:\n    baseUrl: http://host\n"],
  ["an empty entry", "providers:\n  cliproxyapi:\n"],
  ["nothing", ""],
])("models.yml with %s is fine", (_name, content) => {
  profile.write("models.yml", content);
  expect(providerConflict()).toBeUndefined();
});

test("only the file that OMP reads counts", () => {
  const conflict = '{ /* comment */ "providers": { "cliproxyapi": { "apiKey": "a" } }, }';
  expect(providerConflict()).toBeUndefined();
  profile.write("models.json", conflict);
  expect(providerConflict()).toContain(profile.path("models.json"));
  profile.write("models.yaml", "providers: {}");
  expect(providerConflict()).toBeUndefined();
  profile.write("models.yaml", conflict.replace("/* comment */", ""));
  expect(providerConflict()).toContain(profile.path("models.yaml"));
  profile.write("models.yml", "providers: {}");
  expect(providerConflict()).toBeUndefined();
});
