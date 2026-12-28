import { Refusal } from "../refusal.ts";
import { statusLines } from "../status/index.ts";
import { commandText } from "../text/command.ts";
import { say } from "./say.ts";
import type { Subcommand } from "./subcommand.ts";

export const status: Subcommand = {
  name: "status",
  ...commandText.status,
  async run(args, ctx, pi) {
    if (args.length > 0) throw new Refusal(commandText.usage(commandText.status.usage));
    say(ctx, (await statusLines(ctx, pi.getThinkingLevel())).join("\n"), "info");
  },
};
