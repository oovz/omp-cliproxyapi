import { beginConnecting } from "../connection/connect.ts";
import { Refusal } from "../refusal.ts";
import { commandText } from "../text/command.ts";
import { changeConnection } from "./change-connection.ts";
import type { Subcommand } from "./subcommand.ts";

export const key: Subcommand = {
  name: "key",
  ...commandText.key,
  async run(args, ctx) {
    if (args.length > 0) throw new Refusal(commandText.usage(commandText.key.usage));
    const from = beginConnecting(ctx.modelRegistry.authStorage);
    // Not a new address, so nothing else is tried, even if it ends with /v1.
    await changeConnection(ctx, { from, candidates: [from.baseUrl] });
  },
};
