import { beginConnecting } from "../connection/connect.ts";
import { commandText } from "../text/command.ts";
import { changeConnection } from "./change-connection.ts";
import type { Subcommand } from "./subcommand.ts";

export const key: Subcommand = {
  name: "key",
  ...commandText.key,
  async run(_args, ctx) {
    const from = beginConnecting(ctx.modelRegistry.authStorage);
    // Not a new address, so nothing else is tried, even if it ends with /v1.
    await changeConnection(ctx, { from, address: from.baseUrl });
  },
};
