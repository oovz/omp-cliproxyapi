import type { ProviderConfig } from "@oh-my-pi/pi-coding-agent";
import { requireConnection } from "../connection/current.ts";
import { announced } from "../notices.ts";
import { observeHandshake } from "./observed-handshake.ts";
import { requestOptions, withoutKeys } from "./request-options.ts";
import { requireRoute } from "./route.ts";

/**
 * OMP calls this for every inference request of the provider: conversations, subagents, titles, summaries.
 * The same steps for every protocol. What differs belongs into the file of the protocol, and what all of
 * them add to a request into `requestOptions`.
 */
export const stream: NonNullable<ProviderConfig["stream"]> = (model, context, options) => {
  try {
    const connection = requireConnection(options.apiKey);
    const { sending, modelId, row } = requireRoute(connection, model, (sending) =>
      sending.modelId(model, options),
    );
    const reply = sending.stream({
      model: {
        ...model,
        baseUrl: connection.root + sending.basePath,
        headers: withoutKeys(model.headers),
      },
      context,
      options: requestOptions(model, options, connection),
      modelId,
      row,
    });
    observeHandshake(reply);
    return reply;
  } catch (error) {
    throw announced(error);
  }
};
