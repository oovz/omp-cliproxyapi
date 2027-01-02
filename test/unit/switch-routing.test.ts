import { expect, test } from "bun:test";
import { chmodSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { refreshModels } from "../../src/catalog/main-session.ts";
import { switchRouting } from "../../src/catalog/routing.ts";
import { createBinding } from "../../src/profile/binding.ts";
import { updateConfig } from "../../src/profile/config.ts";
import { withProfileLock } from "../../src/profile/files.ts";
import { inspectProfile } from "../../src/status/connection.ts";
import { modelListStatus } from "../../src/status/model-list.ts";
import { list, useRegistry } from "./registry.ts";
import { CONFIG, OTHER_KEY, SNAPSHOT, useEmptyProfile } from "./support.ts";

// Changes of routing through OMP's own model registry and credential store. `a` belongs to moonshot.

const registry = useRegistry();
const profile = useEmptyProfile();

const ENHANCED = "/v1/models?client_version=pi";
const RESPONSES = "openai-responses";
const CHAT = "openai-completions";
const REJECTED = () => Response.json({ error: "Invalid API key" }, { status: 401 });
const DOWN = () => new Response("", { status: 503 });

type Answer = () => Response | Promise<Response>;

async function connected() {
  const host = await registry.connected();
  const answers: { enhanced: Answer; ownership: Answer } = {
    enhanced: () => list({ a: {} }),
    ownership: () => Response.json({ data: [{ id: "a", owned_by: "moonshot" }] }),
  };
  host.cpa.answer = (path) => (path === ENHANCED ? answers.enhanced() : answers.ownership());
  const { modelRegistry } = host;
  return {
    ...{ ...host, answers },
    /** The setting, the saved list and what OMP offers. */
    state: () => ({
      setting: profile.json(CONFIG).routeByModelFamily,
      mode: profile.json(SNAPSHOT).mode,
      saved: profile.json(SNAPSHOT).rows.a?.api,
      offered: host.model("a")?.api as string | undefined,
    }),
    /** Run `before` at the moment in which the setting is saved and the model list is not. */
    afterSaving: (before: () => unknown, after: () => unknown = () => {}) => ({
      modelRegistry: Object.assign(Object.create(modelRegistry), {
        authStorage: modelRegistry.authStorage,
        getProviderModels: modelRegistry.getProviderModels.bind(modelRegistry),
        getProviderDiscoveryState: modelRegistry.getProviderDiscoveryState.bind(modelRegistry),
        async refreshDiscoverableProviders(...args: [string[], "online"]) {
          await before();
          await modelRegistry.refreshDiscoverableProviders(...args);
          await after();
        },
      }) as typeof modelRegistry,
    }),
  };
}

const OFF = { setting: false, mode: "default", saved: RESPONSES, offered: RESPONSES };
const ON = { setting: true, mode: "family", saved: CHAT, offered: CHAT };

const files = () => [profile.read(CONFIG), profile.read(SNAPSHOT)];

/** A gate in front of an answer. `asked` resolves when the request is there. */
function hold(answer: Answer) {
  const asked = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  return {
    asked: asked.promise,
    release: () => release.resolve(),
    answer: async () => {
      asked.resolve();
      await release.promise;
      return answer();
    },
  };
}

const message = (work: Promise<unknown>): Promise<string> =>
  work.then(
    () => "It succeeded",
    (error) => error.message,
  );

test("on and off ask once for each list they need and change the setting, the models and the routes", async () => {
  const { cpa, modelRegistry, state } = await connected();
  profile.write(CONFIG, { ...profile.json(CONFIG), kept: "unknown field" });
  expect(await switchRouting({ modelRegistry }, "family")).toBe(true);
  expect(state()).toEqual(ON);
  expect(cpa.requests).toBe(2);

  expect(await switchRouting({ modelRegistry }, "default")).toBe(true);
  expect(state()).toEqual(OFF);
  expect(cpa.requests).toBe(3);
  expect(profile.json(CONFIG).kept).toBe("unknown field");
});

test("what is already so is neither requested nor written", async () => {
  const { cpa, modelRegistry } = await connected();
  const before = files();
  expect(await switchRouting({ modelRegistry }, "default")).toBe(true);
  expect(files()).toEqual(before);
  expect(cpa.requests).toBe(0);
});

test("the setting alone is not enough: a list made for the other setting is replaced", async () => {
  const { cpa, modelRegistry, state } = await connected();
  await updateConfig({ routeByModelFamily: true });
  expect(await switchRouting({ modelRegistry }, "family")).toBe(true);
  expect(state()).toEqual(ON);
  expect(cpa.requests).toBe(2);

  // The list for this setting is already there, but it is an old one.
  await updateConfig({ routeByModelFamily: false });
  const { fetchedAt } = profile.json(SNAPSHOT);
  expect(await switchRouting({ modelRegistry }, "family")).toBe(true);
  expect(cpa.requests).toBe(4);
  expect(Date.parse(profile.json(SNAPSHOT).fetchedAt)).toBeGreaterThan(Date.parse(fetchedAt));
});

test.each<["enhanced" | "ownership", string, Answer, string]>([
  ["enhanced", "503", DOWN, "HTTP 503"],
  ["ownership", "503", DOWN, "HTTP 503"],
  ["ownership", "404", () => new Response("", { status: 404 }), "HTTP 404"],
  ["ownership", "a page", () => new Response("<html>"), "not with a CLIProxyAPI model list"],
])("if the %s list answers with %s, routing stays off", async (which, _name, answer, reason) => {
  const { answers, modelRegistry, state } = await connected();
  const before = files();
  answers[which] = answer;
  const text = await message(switchRouting({ modelRegistry }, "family"));
  expect(text).toStartWith("Routing by model owner was not changed.");
  expect(text).toContain(reason);
  expect(text).toEndWith("The previous model list stays in use.");
  // It is off, so turning it off is no help.
  expect(text).not.toContain("/cpa routing off");
  expect(files()).toEqual(before);
  expect(state()).toEqual(OFF);
});

test.each(["enhanced", "ownership"] as const)(
  "a key rejected for the %s list keeps the setting and deletes the model list",
  async (which) => {
    const { answers, modelRegistry } = await connected();
    const [config] = files();
    answers[which] = REJECTED;
    answers[which === "enhanced" ? "ownership" : "enhanced"] = DOWN;
    const text = await message(switchRouting({ modelRegistry }, "family"));
    expect(text).toContain("rejected this API key");
    expect(text).toContain("nothing is sent");
    expect(files()).toEqual([config, undefined]);
    // The status explains it as after a refresh.
    expect(modelListStatus(await inspectProfile({ modelRegistry })).join()).toContain(
      "rejected this API key",
    );
  },
);

test("a list already on its way when the key was rejected cannot restore inference", async () => {
  const { answers, modelRegistry } = await connected();
  const held = hold(answers.enhanced);
  answers.enhanced = held.answer;
  const pending = refreshModels({ modelRegistry });
  await held.asked;
  answers.enhanced = () => list({ a: {} });
  answers.ownership = REJECTED;
  expect(await message(switchRouting({ modelRegistry }, "family"))).toContain("rejected this API key");
  held.release();
  await pending;
  expect(profile.read(SNAPSHOT)).toBeUndefined();
  expect(modelListStatus(await inspectProfile({ modelRegistry })).join()).toContain("rejected this API key");
  expect(await refreshModels({ modelRegistry })).toEqual({ models: 1 });
});

test("a newer command cancels one that has saved nothing yet, and its late answer changes nothing", async () => {
  const { answers, cpa, modelRegistry, state } = await connected();
  const before = files();
  const held = hold(answers.ownership);
  answers.ownership = held.answer;
  const on = message(switchRouting({ modelRegistry }, "family"));
  await held.asked;
  // The owner list is still missing, so the first command would otherwise wait on.
  expect(await switchRouting({ modelRegistry }, "default")).toBe(true);
  expect(await on).toContain("newer /cpa routing command");
  held.release();
  await Bun.sleep(100);
  expect(files()).toEqual(before);
  expect(state()).toEqual(OFF);
  expect(cpa.requests).toBe(2);
});

test("of several commands in a row only the last one counts, also between instances of the extension", async () => {
  const { answers, modelRegistry, state } = await connected();
  const held = hold(answers.ownership);
  answers.ownership = held.answer;
  const path = "../../src/catalog/routing.ts?second-instance";
  const second: typeof import("../../src/catalog/routing.ts") = await import(path);
  expect(second.switchRouting).not.toBe(switchRouting);
  const replaced = [
    message(switchRouting({ modelRegistry }, "family")),
    message(second.switchRouting({ modelRegistry }, "default")),
    message(switchRouting({ modelRegistry }, "default")),
  ];
  const last = second.switchRouting({ modelRegistry }, "family");
  held.release();
  expect(await last).toBe(true);
  for (const text of await Promise.all(replaced)) expect(text).toContain("newer /cpa routing command");
  expect(state()).toEqual(ON);
});

test("a command waits for one that is already saving", async () => {
  const { modelRegistry, afterSaving, state } = await connected();
  const held = hold(DOWN);
  const on = switchRouting(afterSaving(held.answer), "family");
  await held.asked;
  expect(profile.json(CONFIG).routeByModelFamily).toBe(true);
  const off = switchRouting({ modelRegistry }, "default");
  await Bun.sleep(50);
  expect(profile.json(CONFIG).routeByModelFamily).toBe(true);
  held.release();
  expect(await Promise.all([on, off])).toEqual([true, true]);
  expect(state()).toEqual(OFF);
});

test("a refresh for the old setting that ends after the change puts nothing back", async () => {
  const { answers, modelRegistry, refreshByOmp, state } = await connected();
  const { enhanced } = answers;
  const held = hold(() => list({ late: {} }));
  answers.enhanced = held.answer;
  const late = refreshByOmp();
  await held.asked;
  answers.enhanced = enhanced;
  await switchRouting({ modelRegistry }, "family");
  held.release();
  await late;
  expect(state()).toEqual(ON);
  expect(Object.keys(profile.json(SNAPSHOT).rows)).toEqual(["a"]);
});

test("a rejected key is not blamed on a change that was replaced", async () => {
  const { answers, modelRegistry, state } = await connected();
  const held = hold(REJECTED);
  answers.ownership = held.answer;
  const on = message(switchRouting({ modelRegistry }, "family"));
  await held.asked;
  const off = switchRouting({ modelRegistry }, "default");
  held.release();
  expect(await on).toContain("newer /cpa routing command");
  expect(await off).toBe(true);
  expect(state()).toEqual(OFF);
});

/** From now on neither the model list nor, except on Windows, the settings can be replaced. */
const freeze = (name: string) =>
  process.platform === "win32"
    ? chmodSync(profile.path(name), 0o400)
    : chmodSync(dirname(profile.path(name)), 0o500);
const thaw = () => {
  chmodSync(dirname(profile.path(CONFIG)), 0o700);
  for (const name of [CONFIG, SNAPSHOT]) chmodSync(profile.path(name), 0o600);
};

test("if the setting cannot be saved, nothing changes", async () => {
  const { answers, modelRegistry, state } = await connected();
  const before = files();
  freeze(CONFIG);
  try {
    expect(await message(switchRouting({ modelRegistry }, "family"))).toStartWith(
      "Routing by model owner was not changed. ",
    );
  } finally {
    thaw();
  }
  expect(files()).toEqual(before);
  expect(state()).toEqual(OFF);
  // The lists that were fetched for it are not used by a later refresh.
  await updateConfig({ routeByModelFamily: true });
  answers.enhanced = () => list({ fresh: {} });
  await refreshModels({ modelRegistry });
  expect(Object.keys(profile.json(SNAPSHOT).rows)).toEqual(["fresh"]);
});

test.each(["family", "default"] as const)(
  "if the model list cannot be saved, the setting goes back: %s",
  async (mode) => {
    const { modelRegistry, afterSaving, state } = await connected();
    if (mode === "default") await switchRouting({ modelRegistry }, "family");
    const [before, list] = [state(), profile.read(SNAPSHOT)];
    let saved: unknown;
    const host = afterSaving(() => {
      saved = profile.json(CONFIG).routeByModelFamily;
      freeze(SNAPSHOT);
    }, thaw);
    const text = await message(switchRouting(host, mode));
    expect(saved).toBe(mode === "family");
    expect(text).toStartWith(
      "Routing by model owner was not changed. The model list could not be refreshed.",
    );
    expect(text).toEndWith("The previous model list stays in use.");
    expect(state()).toEqual(before);
    expect(profile.read(SNAPSHOT)).toBe(list);
    // The failure was about the setting that is not in use.
    expect(modelListStatus(await inspectProfile({ modelRegistry }))).toHaveLength(1);

    expect(await switchRouting({ modelRegistry }, mode)).toBe(true);
    expect(state()).toEqual(mode === "family" ? ON : OFF);
  },
);

test("if the setting cannot go back either, both reasons and the way out are named", async () => {
  const { modelRegistry, afterSaving } = await connected();
  const list = profile.read(SNAPSHOT);
  const host = afterSaving(() => {
    freeze(SNAPSHOT);
    freeze(CONFIG);
  });
  let text: string;
  try {
    text = await message(switchRouting(host, "family"));
  } finally {
    thaw();
  }
  expect(text).toStartWith("Routing by model owner is now on, but");
  expect(text).toContain("could not be put back");
  expect(text).toContain("/cpa refresh");
  expect(profile.json(CONFIG).routeByModelFamily).toBe(true);
  expect(profile.read(SNAPSHOT)).toBe(list);
  await refreshModels({ modelRegistry });
  expect(profile.json(SNAPSHOT).mode).toBe("family");
});

test("a setting that someone else changed meanwhile does not go back", async () => {
  const { afterSaving } = await connected();
  const binding = createBinding("http://elsewhere", OTHER_KEY);
  const host = afterSaving(() => updateConfig({ binding }));
  expect(await message(switchRouting(host, "family"))).not.toBe("It succeeded");
  expect(profile.json(CONFIG)).toMatchObject({ routeByModelFamily: true, binding });
});

test("if only OMP misses the new list, the setting stays and the user learns what to do", async () => {
  const { afterSaving } = await connected();
  const host = afterSaving(() => {});
  host.modelRegistry.getProviderModels = () => [];
  const text = await message(switchRouting(host, "family"));
  expect(text).toStartWith("Routing by model owner is now on, but");
  expect(text).toContain("Run /cpa refresh again");
  expect(profile.json(CONFIG).routeByModelFamily).toBe(true);
  expect(profile.json(SNAPSHOT).mode).toBe("family");
});

test.each([{ routeByModelFamily: true }, { binding: createBinding("http://elsewhere", OTHER_KEY) }])(
  "a change by another process while the lists are fetched wins: %j",
  async (change) => {
    const { answers, modelRegistry } = await connected();
    const { enhanced } = answers;
    answers.enhanced = async () => {
      await updateConfig(change);
      return enhanced();
    };
    const [, list] = files();
    expect(await message(switchRouting({ modelRegistry }, "family"))).toContain("changed");
    expect(profile.json(CONFIG)).toMatchObject(change);
    expect(profile.read(SNAPSHOT)).toBe(list);
  },
);

test("if the process ends after the setting was saved, the list stays usable and the next refresh follows", async () => {
  const { modelRegistry, afterSaving, state } = await connected();
  const before = readFileSync(profile.path(SNAPSHOT), "utf8");
  const ended = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();
  const host = afterSaving(async () => {
    reached.resolve();
    await ended.promise;
  });
  const cut = message(switchRouting(host, "family"));
  await reached.promise;
  expect(state()).toEqual({ ...OFF, setting: true });
  expect(profile.read(SNAPSHOT)).toBe(before);
  // Nothing is locked while it waits, so whoever comes next can go on.
  await withProfileLock(async () => {});
  expect(modelListStatus(await inspectProfile({ modelRegistry }))[0]).toContain("Run /cpa refresh");
  await refreshModels({ modelRegistry });
  expect(state()).toEqual(ON);
  ended.resolve();
  await cut;
});

test("without a usable connection only the setting is saved", async () => {
  const { cpa, modelRegistry } = await connected();
  const { baseUrl, ...rest } = profile.json(CONFIG);
  profile.write(CONFIG, { ...rest, baseUrl: "http://127.0.0.1:1" });
  const list = profile.read(SNAPSHOT);
  expect(await switchRouting({ modelRegistry }, "family")).toBe(false);
  expect(profile.json(CONFIG)).toEqual({ ...rest, baseUrl: "http://127.0.0.1:1", routeByModelFamily: true });
  profile.write(CONFIG, { ...rest, baseUrl });
  await modelRegistry.authStorage.credentials.remove("cliproxyapi");
  expect(await switchRouting({ modelRegistry }, "family")).toBe(false);
  expect(profile.json(CONFIG).routeByModelFamily).toBe(true);
  expect(profile.read(SNAPSHOT)).toBe(list);
  expect(cpa.requests).toBe(0);
});

test("damaged settings are reported and kept", async () => {
  const { cpa, modelRegistry } = await connected();
  profile.write(CONFIG, "{");
  expect(await message(switchRouting({ modelRegistry }, "family"))).toContain("settings file is damaged");
  expect(profile.read(CONFIG)).toBe("{");
  expect(cpa.requests).toBe(0);
});
