import type { ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent";
import { cacheStatus } from "./cache.ts";
import { connectionStatus } from "./connection.ts";
import { grammarToolsStatus } from "./grammar-tools.ts";
import { hostStatus } from "./host.ts";
import { instructionsStatus } from "./instructions.ts";
import { limitsStatus } from "./limits.ts";
import { modelListStatus } from "./model-list.ts";
import { protocolStatus } from "./protocol.ts";
import { routingStatus } from "./routing.ts";

/** Lines about one subject. Reads only what is already known: showing the status sends no request. */
export type StatusItem = (ctx: ExtensionCommandContext) => string[] | Promise<string[]>;

/** In the order in which they are shown. */
const ITEMS: readonly StatusItem[] = [
  connectionStatus,
  hostStatus,
  modelListStatus,
  routingStatus,
  protocolStatus,
  // What OMP does with the current model
  limitsStatus,
  instructionsStatus,
  cacheStatus,
  grammarToolsStatus,
];

export async function statusLines(ctx: ExtensionCommandContext): Promise<string[]> {
  return (await Promise.all(ITEMS.map((item) => item(ctx)))).flat();
}
