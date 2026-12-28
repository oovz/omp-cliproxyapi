import type { ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent";
import { cacheStatus } from "./cache.ts";
import { connectionStatus } from "./connection.ts";
import { effortUpdatesStatus } from "./effort-updates.ts";
import { grammarToolsStatus } from "./grammar-tools.ts";
import { hostStatus } from "./host.ts";
import { instructionsStatus } from "./instructions.ts";
import { limitsStatus } from "./limits.ts";
import { modelListStatus } from "./model-list.ts";
import { protocolStatus } from "./protocol.ts";
import { realModelStatus } from "./real-model.ts";
import { routingStatus } from "./routing.ts";
import { transportStatus } from "./transport.ts";

/**
 * Lines about one subject. Reads only what is already known: showing the status sends no request.
 * `level` is the reasoning level of the session, which OMP does not include in the context.
 */
export type StatusItem = (ctx: ExtensionCommandContext, level?: string) => string[] | Promise<string[]>;

/** In the order in which they are shown. */
const ITEMS: readonly StatusItem[] = [
  connectionStatus,
  hostStatus,
  modelListStatus,
  routingStatus,
  protocolStatus,
  realModelStatus,
  transportStatus,
  // What OMP does with the current model
  limitsStatus,
  instructionsStatus,
  cacheStatus,
  effortUpdatesStatus,
  grammarToolsStatus,
];

export async function statusLines(ctx: ExtensionCommandContext, level?: string): Promise<string[]> {
  return (await Promise.all(ITEMS.map((item) => item(ctx, level)))).flat();
}
