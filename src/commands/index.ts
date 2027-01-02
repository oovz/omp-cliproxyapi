import type { ExtensionAPI, ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent";
import { Refusal } from "../refusal.ts";
import { statusLines } from "../status/index.ts";
import { commandText } from "../text/command.ts";
import { key } from "./key.ts";
import { refresh } from "./refresh.ts";
import { routing } from "./routing.ts";
import { say } from "./say.ts";
import { status } from "./status.ts";
import type { Subcommand } from "./subcommand.ts";
import { url } from "./url.ts";

/** In the order in which `/cpa` lists them. */
const SUBCOMMANDS: readonly Subcommand[] = [status, refresh, routing, url, key];

export function registerCommands(pi: ExtensionAPI): void {
  pi.registerCommand("cpa", {
    description: commandText.description,
    handler: (input, ctx) => run(input, ctx, pi),
  });
}

async function run(input: string, ctx: ExtensionCommandContext, pi: ExtensionAPI): Promise<void> {
  // Without an interface neither questions nor results would be seen, so no subcommand starts at all.
  if (!ctx.hasUI) throw new Refusal(commandText.needsInterface);
  const [name = "", ...args] = input.split(/\s+/).filter(Boolean);
  try {
    if (!name) return say(ctx, await overview(ctx, pi), "info");
    const subcommand = SUBCOMMANDS.find((candidate) => candidate.name === name);
    if (!subcommand) throw new Refusal(commandText.unknown(usages()));
    if (args.length > 0 && !subcommand.takesArgument) throw new Refusal(commandText.usage(subcommand.usage));
    await subcommand.run(args, ctx, pi);
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    say(ctx, error.notice, "error");
  }
}

async function overview(ctx: ExtensionCommandContext, pi: ExtensionAPI): Promise<string> {
  const commands = SUBCOMMANDS.map(({ usage, summary }) => commandText.entry(usage, summary));
  const status = await statusLines(ctx, pi.getThinkingLevel());
  return [...status, "", commandText.commands, ...commands].join("\n");
}

const usages = () => [commandText.root, ...SUBCOMMANDS.map(({ usage }) => usage)];
