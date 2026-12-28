import { expect, test } from "bun:test";
import type { ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent";
import { cacheStatus } from "../../src/status/cache.ts";
import { instructionsStatus } from "../../src/status/instructions.ts";

// How a real session looks is covered by the scenarios. These are the states that need no session.

const context = (model?: object) => ({ model, cwd: "/nowhere" }) as unknown as ExtensionCommandContext;
const own = (compat: object, more: object = {}) =>
  context({ provider: "cliproxyapi", api: "openai-responses", reasoning: false, compat, ...more });

test.each([
  ["no model", context()],
  ["a model of another provider", context({ provider: "other", api: "openai-responses", compat: {} })],
])("with %s, both items say that they do not apply", async (_case, ctx) => {
  const reason = "does not apply, because the current model is not from CLIProxyAPI";
  expect(await instructionsStatus(ctx)).toEqual([`Developer instructions: ${reason}`]);
  expect(await cacheStatus(ctx)).toEqual([`Prompt cache: ${reason}`]);
});

test.each([
  ["on, system instructions are sent as developer messages", own({ uncachedInstructions: true })],
  ['off, system instructions are sent in the "instructions" field', own({ uncachedInstructions: false })],
  // Set by the user in modelOverrides. OMP then uses the role for reasoning models only.
  ["on, ", own({ supportsDeveloperRole: true }, { reasoning: true })],
  ["off, ", own({ supportsDeveloperRole: true })],
  ["do not apply to the protocol of this model", own({}, { api: "anthropic-messages" })],
])("developer instructions: %s", async (state, ctx) => {
  const [line] = await instructionsStatus(ctx);
  expect(line).toStartWith(`Developer instructions: ${state}`);
});

test("a cache setting that cannot be read is not guessed", async () => {
  expect(await cacheStatus(own({}))).toEqual(["Prompt cache: unknown, the OMP setting could not be read"]);
});
