import { parseAddress } from "../connection/address.ts";
import { beginConnecting } from "../connection/connect.ts";
import { savedKey } from "../connection/current.ts";
import { Refusal } from "../refusal.ts";
import { connectionStatus, inspectProfile } from "../status/connection.ts";
import { commandText } from "../text/command.ts";
import { connectionText } from "../text/connection.ts";
import { changeConnection } from "./change-connection.ts";
import { say } from "./say.ts";
import type { Subcommand } from "./subcommand.ts";

export const url: Subcommand = {
  name: "url",
  takesArgument: true,
  ...commandText.url,
  async run([input, ...more], ctx) {
    if (more.length > 0) throw new Refusal(commandText.usage(commandText.url.usage));
    if (input === undefined) return say(ctx, connectionStatus(await inspectProfile(ctx)).join("\n"), "info");

    const address = parseAddress(input);
    const { authStorage } = ctx.modelRegistry;
    const from = beginConnecting(authStorage);
    if (address === from.baseUrl) {
      return say(
        ctx,
        [connectionText.sameAddress, ...connectionStatus(await inspectProfile(ctx))].join("\n"),
        "info",
      );
    }
    await changeConnection(ctx, { from, address, saved: await savedKey(authStorage) });
  },
};
