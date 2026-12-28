import { expect, test } from "bun:test";
import type { ExtensionAPI, ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent";
import { registerCommands } from "../../src/commands/index.ts";
import { KEY, useEmptyProfile } from "./support.ts";

useEmptyProfile();

/** What the user sees after typing `/cpa <input>`. */
async function run(input: string) {
  const shown: string[] = [];
  let handler = async (_input: string, _ctx: ExtensionCommandContext) => {};
  registerCommands({
    registerCommand: (_name: string, command: { handler: typeof handler }) => {
      handler = command.handler;
    },
  } as unknown as ExtensionAPI);
  const ctx = { hasUI: true, ui: { notify: (message: string) => shown.push(message) } };
  await handler(input, ctx as unknown as ExtensionCommandContext);
  return shown;
}

test("an unknown command is not repeated, because it can be a pasted key", async () => {
  for (const [input, usage] of [
    [KEY, "/cpa url"],
    [`${KEY} url`, "/cpa refresh"],
    [`url ${KEY}`, "Enter a full address"],
    [`url http://127.0.0.1:1 ${KEY}`, "/cpa url"],
    [`key ${KEY}`, "/cpa key"],
    [`status ${KEY}`, "/cpa status"],
    [`refresh ${KEY}`, "/cpa refresh"],
    [`routing ${KEY}`, "/cpa routing [on|off]"],
    [`routing on ${KEY}`, "/cpa routing [on|off]"],
  ] as const) {
    const [message, ...more] = await run(input);
    expect(message).toContain(usage);
    expect(message).not.toContain(KEY);
    expect(more).toEqual([]);
  }
});
