import { expect, test } from "bun:test";
import { join } from "node:path";
import { pack } from "../drivers/candidate.ts";
import { temporaryDirectory } from "../drivers/fixtures.ts";
import { PROBE } from "../probe/driver.ts";
import { runScenarios } from "./run.ts";

// Checks of OMP itself, with the probe in place of the extension.

test("subagents on worker threads reach the provider hooks", async () => {
  const directory = join(import.meta.dir, "../smoke");
  const report = await runScenarios({
    ids: ["SUBAGENTS"],
    list: join(directory, "scenarios.json"),
    directory,
  });
  expect(report).toMatchObject({ ok: true, scenarios: { SUBAGENTS: "passed" } });
}, 240_000);

test("a provider with the placeholder address passes C11", async () => {
  await using packed = await temporaryDirectory();
  const file = await pack(PROBE.path, packed.path);
  const report = await runScenarios({ ids: ["C11"], package: file });
  expect(report).toMatchObject({ ok: true, scenarios: { C11: "passed" } });
}, 240_000);
