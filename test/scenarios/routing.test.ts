import { expect } from "bun:test";
import { type Channel, startBench } from "../bench/index.ts";
import { OWNERSHIP_CATALOG } from "../bench/proxy.ts";
import { type Scenario, scenario } from "../runner/scenario.ts";
import { PROTOCOL_CASES, pathOf } from "./protocol-cases.ts";
import { CONFIG, signIn } from "./support.ts";

interface Owned {
  id: string;
  owned_by?: string;
}

/** CLIProxyAPI reports the name of such a channel as the owner of its models. */
const ownedBy = (name: string, ...aliases: string[]): Channel => ({
  ...{ kind: "chat", name },
  models: aliases.map((alias) => ({ name: `upstream-${alias}`, alias })),
});

/**
 * Turn routing by owner on, sign in for the first time and send a message to every model. `rewrite` changes
 * the list of owners. Returns the path at which each model arrived.
 */
async function route(s: Scenario, channels: Channel[], rewrite: (list: Owned[]) => Owned[]) {
  const bench = await s.use(startBench({ channels }));
  const omp = await s.omp();
  await omp.writeAgentFile(CONFIG, JSON.stringify({ routeByModelFamily: true }));
  const rewritten = bench.proxy.inject({
    path: OWNERSHIP_CATALOG,
    rewrite: ({ data, ...rest }) => ({ ...rest, data: rewrite(data) }),
  });
  await signIn(omp, bench);
  expect(rewritten.fired).toBe(1);
  expect(bench.proxy.requests.map(({ path }) => path).sort()).toEqual([
    "/v1/models",
    "/v1/models?client_version=pi",
  ]);

  bench.proxy.requests.length = 0;
  const models = channels.flatMap((channel) => channel.models.map(({ alias }) => alias));
  await using rpc = await omp.rpc({ args: ["--model", `cliproxyapi/${models[0]}`] });
  for (const modelId of models) {
    await rpc.request({ type: "set_model", provider: "cliproxyapi", modelId });
    expect([modelId, await rpc.prompt("Hello")]).toMatchObject([
      modelId,
      { status: "completed", text: "OK" },
    ]);
  }
  expect(bench.proxy.requests.map(({ method, client }) => [method, client.status])).toEqual(
    models.map(() => ["POST", 200]),
  );
  return bench.proxy.requests.map(({ body, path }) => [body?.model, path]);
}

for (const protocol of PROTOCOL_CASES) {
  const { name, owners } = protocol;
  if (owners.length === 0) continue;
  scenario(`R2/${name}`, `models of ${owners.join(" and ")} use a protocol of their own`, async (s) => {
    const channels = owners.map((owner) => ownedBy(owner, `team/${owner}/model`, `${owner}-model`));
    const routes = await route(s, channels, (list) => {
      // The two lists must be matched by name, not by position.
      expect(new Set(list.map(({ owned_by }) => owned_by))).toEqual(new Set(owners));
      return [{ id: "team/unlisted", owned_by: "openai" }, ...list.toReversed()];
    });
    expect(routes).toEqual(
      owners
        .flatMap((owner) => [`team/${owner}/model`, `${owner}-model`])
        .map((model) => [model, pathOf(protocol, model)]),
    );
  });
}

scenario("R2/chat", "every model without a clear exception keeps standard Responses", async (s) => {
  const unclear = ["team/empty", "team/no-field", "team/not-listed", "team/two-owners"];
  const others = ["xai", "Moonshot", "moonshot-proxy"];
  const channels: Channel[] = [
    { kind: "codex", models: [{ name: "gpt-5.5", alias: "team/openai" }] },
    ...others.map((owner) => ownedBy(owner, `team/${owner}`)),
    ownedBy("moonshot", "team/clear", ...unclear),
  ];
  const routes = await route(s, channels, (list) => {
    // CLIProxyAPI really reports these owners. Only what it cannot be made to report is edited in.
    const owners = Object.fromEntries(list.map(({ id, owned_by }) => [id, owned_by]));
    expect(owners).toMatchObject({
      "team/openai": "openai",
      ...Object.fromEntries(others.map((owner) => [`team/${owner}`, owner])),
      ...Object.fromEntries(["team/clear", ...unclear].map((id) => [id, "moonshot"])),
    });
    return list.toReversed().flatMap((row) => {
      if (row.id === "team/empty") return [{ ...row, owned_by: "" }];
      if (row.id === "team/no-field") return [{ id: row.id }];
      if (row.id === "team/not-listed") return [];
      if (row.id === "team/two-owners") return [row, { ...row, owned_by: "openai" }];
      return [row];
    });
  });
  const ids = channels.flatMap((channel) => channel.models.map(({ alias }) => alias));
  expect(routes).toEqual(
    ids.map((id) => [id, id === "team/clear" ? "/v1/chat/completions" : "/v1/responses"]),
  );
});
