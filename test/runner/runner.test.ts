import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { REPOSITORY } from "../drivers/candidate.ts";
import { temporaryDirectory } from "../drivers/fixtures.ts";
import { toolEnvironment } from "../drivers/process.ts";
import { type Outcome, requiredOn, type ScenarioDefinition, select } from "./plan.ts";
import { runScenarios } from "./run.ts";

const LIST: ScenarioDefinition[] = [
  { id: "X1", title: "first", platforms: "all" },
  { id: "X2/chat", title: "second, chat", platforms: "windows" },
  { id: "X2/gemini", title: "second, gemini", platforms: "windows" },
  { id: "X10", title: "tenth", platforms: "windows" },
];

/** Run the real runner on a scenario file with this body. */
async function run(
  ids: string[],
  body: string,
): Promise<{ ok: boolean; scenarios: Record<string, Outcome> }> {
  await using scratch = await temporaryDirectory();
  const directory = join(scratch.path, "scenarios");
  await mkdir(directory);
  const list = join(scratch.path, "list.json");
  await writeFile(list, JSON.stringify(LIST));
  const helper = join(REPOSITORY, "test/runner/scenario.ts").replaceAll("\\", "/");
  await writeFile(
    join(directory, "fixture.test.ts"),
    `import { describe, test } from "bun:test"; import { scenario } from "${helper}";\n${body}`,
  );
  const { ok, scenarios } = await runScenarios({ ids, list, directory });
  return { ok, scenarios };
}

test("passes when every case of every requested scenario passed", async () => {
  const body = `scenario("X1", "one", async () => {}); scenario("X1", "two", async () => {});
    scenario("X10", async () => { throw new Error("not requested"); });`;
  expect(await run(["X1"], body)).toEqual({ ok: true, scenarios: { X1: "passed" } });
});

test.each<[string, string, Outcome]>([
  ["no case exists", `scenario("X10", async () => {});`, "missing"],
  ["the scenario directory has no tests at all", "", "missing"],
  [
    "one of several cases fails",
    `scenario("X1", "a", async () => {}); scenario("X1", "b", async () => { throw 1; });`,
    "failed",
  ],
  ["a case is skipped", `describe.skip("later", () => scenario("X1", async () => {}));`, "failed"],
  ["a case does not finish", `scenario("X1", () => new Promise(() => {}), { timeout: 100 });`, "failed"],
  [
    "cleaning up fails",
    `scenario("X1", async (s) => { await s.use({ [Symbol.asyncDispose]: async () => { throw new Error("stuck"); } }); });`,
    "failed",
  ],
])("fails when %s", async (_name, body, outcome) => {
  expect(await run(["X1"], body)).toEqual({ ok: false, scenarios: { X1: outcome } });
});

test("fails when another case is singled out", async () => {
  const body = `describe.only("focus", () => scenario("X1", "a", async () => {})); scenario("X1", "b", async () => {});`;
  // Bun refuses `only` when the CI variable is set and skips the other case otherwise. Neither may count as a pass.
  const { ok, scenarios } = await run(["X1"], body);
  expect(ok).toBe(false);
  expect(scenarios.X1).not.toBe("passed");
});

test("fails when a scenario file is broken, even if the requested scenario passed", async () => {
  const body = `scenario("X1", async () => {}); scenario("X99", async () => {});`;
  expect((await run(["X1"], body)).ok).toBe(false);
});

test("a timed out case still releases what it was starting", async () => {
  await using scratch = await temporaryDirectory();
  const marker = join(scratch.path, "released").replaceAll("\\", "/");
  const body = `scenario("X1", async (s) => {
    await s.use(Bun.sleep(300).then(() => ({ [Symbol.asyncDispose]: async () => { await Bun.write("${marker}", "yes"); } })));
    await new Promise(() => {});
  }, { timeout: 100 });`;
  expect((await run(["X1"], body)).ok).toBe(false);
  expect(await Bun.file(marker).exists()).toBe(true);
});

test("IDs are matched exactly, or by their protocol parts, and unknown ones are refused", () => {
  expect(select(LIST, ["X1"])).toEqual(["X1"]);
  expect(select(LIST, ["X2"])).toEqual(["X2/chat", "X2/gemini"]);
  expect(select(LIST, ["X2/chat"])).toEqual(["X2/chat"]);
  expect(() => select(LIST, ["X1", "X3"])).toThrow("X3");
  expect(() => select(LIST, [])).toThrow("No scenarios");
});

test("a release run needs every scenario of the platform", () => {
  expect(requiredOn(LIST, "windows")).toEqual(["X1", "X2/chat", "X2/gemini", "X10"]);
  expect(requiredOn(LIST, "linux")).toEqual(["X1"]);
  expect(requiredOn(LIST, "all")).toEqual(["X1"]);
});

test("a package with another digest than expected is not tested at all", async () => {
  await using scratch = await temporaryDirectory();
  const file = join(scratch.path, "package.tgz");
  const marker = join(scratch.path, "ran").replaceAll("\\", "/");
  await writeFile(file, "content");
  await writeFile(join(scratch.path, "any.test.ts"), `await Bun.write("${marker}", "yes");`);
  for (const sha512 of ["0".repeat(128), ""]) {
    const running = runScenarios({ ids: ["X1"], directory: scratch.path, package: file, sha512 });
    await expect(running).rejects.toThrow("another SHA-512 digest");
  }
  expect(await Bun.file(marker).exists()).toBe(false);
});

test.each([
  [["Z9"]],
  [[]],
  [["--all", "C1"]],
  [["--all", "--platform", "beos"]],
  [["--all", "--sha512", "0"]],
])("the command refuses %j before running anything", async (args) => {
  const child = Bun.spawn([process.execPath, join(REPOSITORY, "test/runner/cli.ts"), ...args], {
    env: toolEnvironment(),
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(await child.exited).toBe(2);
  expect(await new Response(child.stderr).text()).toContain("Usage:");
});

test("scenarios do not inherit keys from the person who runs them", async () => {
  process.env.FIXTURE_API_KEY = "real-looking";
  const body = `scenario("X1", async () => { if (process.env.FIXTURE_API_KEY) throw new Error("inherited"); });`;
  expect((await run(["X1"], body)).ok).toBe(true);
  delete process.env.FIXTURE_API_KEY;
});
