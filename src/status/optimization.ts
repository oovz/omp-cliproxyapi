import type { Model } from "@oh-my-pi/pi-ai/types";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { PROVIDER_ID } from "../identity.ts";
import { statusText } from "../text/status.ts";
import type { StatusItem } from "./index.ts";

/** One line about something OMP does with the current model. `describe` gets the model as OMP uses it. */
export function optimization(
  label: string,
  describe: (model: Model, ctx: ExtensionContext) => string | Promise<string>,
): StatusItem {
  return async (ctx) => {
    const { model } = ctx;
    const state = model?.provider === PROVIDER_ID ? await describe(model, ctx) : statusText.otherProvider;
    return [statusText.line(label, state)];
  };
}
