import { describeFailure, refreshModels } from "../catalog/main-session.ts";
import { catalogText } from "../text/catalog.ts";
import { commandText } from "../text/command.ts";
import { say } from "./say.ts";
import type { Subcommand } from "./subcommand.ts";

export const refresh: Subcommand = {
  name: "refresh",
  ...commandText.refresh,
  async run(_args, ctx) {
    const result = await refreshModels(ctx);
    if ("error" in result) say(ctx, describeFailure(ctx, result.error), "error");
    else say(ctx, catalogText.refreshed(result.models, result.blocked), result.blocked ? "warning" : "info");
  },
};
