import type { ExtensionAPI, ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent";

/** One `/cpa <name>`. Each has its own file and an entry in the list in `index.ts`. */
export interface Subcommand {
  name: string;
  takesArgument?: boolean;
  /** The complete command with its arguments, as shown to the user. */
  usage: string;
  summary: string;
  /**
   * Only called with an interface. A thrown Refusal is shown to the user. `pi` belongs to the same session as
   * `ctx` and knows what that lacks, such as the reasoning level.
   */
  run(args: string[], ctx: ExtensionCommandContext, pi: ExtensionAPI): Promise<void>;
}
