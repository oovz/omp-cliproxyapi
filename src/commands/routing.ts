import type { ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent";
import { switchRouting } from "../catalog/routing.ts";
import type { RoutingMode } from "../connection/current.ts";
import { Refusal } from "../refusal.ts";
import { inspectProfile } from "../status/connection.ts";
import { modelListStatus, protocolCounts } from "../status/model-list.ts";
import { routingStatus } from "../status/routing.ts";
import { commandText } from "../text/command.ts";
import { routingText } from "../text/routing.ts";
import { say } from "./say.ts";
import type { Subcommand } from "./subcommand.ts";

const MODES: ReadonlyMap<string | undefined, RoutingMode> = new Map([
  ["on", "family"],
  ["off", "default"],
]);

export const routing: Subcommand = {
  name: "routing",
  takesArgument: true,
  ...commandText.routing,
  async run(args, ctx) {
    const mode = MODES.get(args[0]);
    if (args.length > 1 || (args.length === 1 && !mode)) {
      throw new Refusal(commandText.usage(commandText.routing.usage));
    }
    const isApplied = !mode || (await switchRouting(ctx, mode));
    const lines = await overview(ctx);
    say(ctx, (isApplied ? lines : [...lines, routingText.notConnected]).join("\n"), "info");
  },
};

/** The first lines are the same as in `/cpa status`. */
async function overview(ctx: ExtensionCommandContext): Promise<string[]> {
  const items = [routingStatus, modelListStatus, protocolCounts];
  const profile = await inspectProfile(ctx);
  return items.flatMap((item) => item(profile));
}
