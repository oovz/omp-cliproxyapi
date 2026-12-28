import type { ProviderConfig } from "@oh-my-pi/pi-coding-agent";
import { requireConnection } from "../connection/current.ts";
import { Refusal } from "../refusal.ts";
import { requestText } from "../text/request.ts";

/**
 * OMP calls this for every inference request of the provider. Without it, OMP would try to reach the
 * placeholder address and repeat the attempt for minutes.
 */
export const stream: NonNullable<ProviderConfig["stream"]> = (_model, _context, options) => {
  requireConnection(options.apiKey);
  throw new Refusal(requestText.sendingUnavailable);
};
