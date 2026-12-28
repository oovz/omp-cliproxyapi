import type { ProviderConfig } from "@oh-my-pi/pi-coding-agent";
import { announced } from "../notices.ts";
import { Refusal } from "../refusal.ts";
import { requestText } from "../text/request.ts";

/**
 * OMP offers image generation with models of a known name. Without this hook it would send the request
 * itself, past every check of the connection.
 */
export const generateImage: NonNullable<ProviderConfig["generateImage"]> = async () => {
  throw announced(new Refusal(requestText.noImages));
};
