import type { ProviderConfig } from "@oh-my-pi/pi-coding-agent";
import { announced } from "../notices.ts";
import { Refusal } from "../refusal.ts";
import { requestText } from "../text/request.ts";

/**
 * OMP lets models with a known name search the web. Without this hook it would send the search itself, past
 * every check of the connection.
 */
export const webSearch: NonNullable<ProviderConfig["webSearch"]> = async () => {
  throw announced(new Refusal(requestText.noWebSearch));
};
