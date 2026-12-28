import type { ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent";

/** One `/cpa <name>`. Each has its own file and an entry in the list in `index.ts`. */
export interface Subcommand {
  name: string;
  /** The complete command with its arguments, as shown to the user. */
  usage: string;
  summary: string;
  /** Only called with an interface. A thrown Refusal is shown to the user. */
  run(args: string[], ctx: ExtensionCommandContext): Promise<void>;
}
