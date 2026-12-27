import { expect, test } from "bun:test";
import { join } from "node:path";
import { pack } from "../drivers/candidate.ts";
import { copyExtension, temporaryDirectory } from "../drivers/fixtures.ts";
import { runScenarios } from "./run.ts";

const directory = join(import.meta.dir, "../smoke");

test("a scenario uses the bench and OMP together, with the checkout and with a packed file", async () => {
  await using scratch = await temporaryDirectory();
  const file = await pack(
    await copyExtension(join(scratch.path, "source"), {}),
    join(scratch.path, "packed"),
  );
  const common = { ids: ["SMOKE"], list: join(directory, "scenarios.json"), directory };

  const linked = await runScenarios(common);
  expect(linked).toMatchObject({ ok: true, extension: { kind: "checkout" }, scenarios: { SMOKE: "passed" } });

  const packed = await runScenarios({ ...common, package: file });
  expect(packed).toMatchObject({
    ok: true,
    extension: { kind: "package", sha512: expect.stringMatching(/^[0-9a-f]{128}$/) },
    scenarios: { SMOKE: "passed" },
  });
}, 180_000);
