import type { ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent";
import { connectionStatus } from "./connection.ts";

/** Lines about one subject. Reads only what is already known: showing the status sends no request. */
export type StatusItem = (ctx: ExtensionCommandContext) => string[] | Promise<string[]>;

/** In the order in which they are shown. */
const ITEMS: readonly StatusItem[] = [connectionStatus];

export async function statusLines(ctx: ExtensionCommandContext): Promise<string[]> {
  return (await Promise.all(ITEMS.map((item) => item(ctx)))).flat();
}
