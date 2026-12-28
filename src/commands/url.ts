import { Refusal } from "../refusal.ts";
import { connectionStatus } from "../status/connection.ts";
import { commandText } from "../text/command.ts";
import { say } from "./say.ts";
import type { Subcommand } from "./subcommand.ts";

export const url: Subcommand = {
  name: "url",
  ...commandText.url,
  async run(args, ctx) {
    if (args.length > 0) throw new Refusal(commandText.usage(commandText.url.usage));
    say(ctx, (await connectionStatus(ctx)).join("\n"), "info");
  },
};
