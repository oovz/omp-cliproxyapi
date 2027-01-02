import { expect } from "bun:test";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { startBench } from "../bench/index.ts";
import { scenario } from "../runner/scenario.ts";
import { activeLogins, CONFIG, SNAPSHOT, signIn } from "./support.ts";

const COMMANDS = [
  ...[
    "/cpa",
    "/cpa status",
    "/cpa refresh",
    "/cpa routing",
    "/cpa routing on",
    "/cpa url",
    "/cpa url http://127.0.0.1:1",
    "/cpa key",
    "/cpa something else",
  ],
];
const EXPLANATION = "/cpa needs the OMP interface. Nothing was changed.";

for (const connected of [false, true]) {
  scenario("C12", connected ? "signed in" : "not signed in", async (s) => {
    const bench = await s.use(startBench());
    const omp = await s.omp();
    // Print and RPC mode end at once when no model is available at all.
    const args = ["--model", await omp.addOtherModel()];
    if (connected) {
      await signIn(omp, bench);
      expect(bench.proxy.requests).toHaveLength(1);
    }
    await using headless = await omp.rpc({ args, ui: false });
    const state = async () => {
      const files = await Promise.all(
        [CONFIG, SNAPSHOT].map(async (name) => {
          const content = await omp.readAgentFile(name);
          if (content === undefined) return;
          return { content, modified: (await stat(join(omp.agentDir, name))).mtimeMs };
        }),
      );
      return { files, logins: activeLogins(omp) };
    };
    const before = await state();
    expect(before.files.every((file) => file !== undefined)).toBe(connected);
    expect(before.logins).toMatchObject(connected ? [{ key: bench.keys.primary }] : []);
    bench.reset();

    for (const command of COMMANDS) {
      const { stderr } = await omp.print(command, { args });
      expect([command, stderr]).toEqual([command, expect.stringContaining(EXPLANATION)]);
      expect(await state()).toEqual(before);
    }
    for (const command of COMMANDS) {
      const { frames } = await headless.prompt(command);
      const errors = frames.filter(({ type }) => type === "extension_error").map(({ error }) => error);
      expect([command, errors]).toEqual([command, [expect.stringContaining(EXPLANATION)]]);
      expect(await state()).toEqual(before);
    }
    expect(bench.proxy.requests).toEqual([]);

    // Control: with an interface the same command answers.
    await using rpc = await omp.rpc({ args });
    const { frames } = await rpc.prompt("/cpa");
    const message = frames.find(({ method }) => method === "notify")?.message;
    expect(message).toStartWith(connected ? "CLIProxyAPI is connected." : "CLIProxyAPI is not connected.");
  });
}
