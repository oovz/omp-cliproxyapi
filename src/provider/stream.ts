import type { Api, Model, StreamOptions } from "@oh-my-pi/pi-ai/types";
import type { ProviderConfig } from "@oh-my-pi/pi-coding-agent";
import { PROTOCOLS } from "../catalog/models.ts";
import { lastFailure } from "../catalog/refresh.ts";
import { isKeyRejection } from "../catalog/request.ts";
import { readSnapshot } from "../catalog/snapshot.ts";
import { type Connection, requireConnection } from "../connection/current.ts";
import { announced } from "../notices.ts";
import { Refusal } from "../refusal.ts";
import { requestText } from "../text/request.ts";
import { observeHandshake } from "./observed-handshake.ts";
import { requestOptions, withoutKeys } from "./request-options.ts";

/**
 * OMP calls this for every inference request of the provider: conversations, subagents, titles, summaries.
 * The same steps for every protocol. What differs belongs into the file of the protocol, and what all of
 * them add to a request into `requestOptions`.
 */
export const stream: NonNullable<ProviderConfig["stream"]> = (model, context, options) => {
  try {
    const connection = requireConnection(options.apiKey);
    const { sending, modelId, row } = requireRoute(connection, model, options);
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

/**
 * Find out how to send to the model that will really be asked. OMP keeps a model list of its own that can be
 * older or belong to another connection, so only the snapshot decides. Throws a Refusal.
 */
function requireRoute(connection: Connection, model: Model<Api>, options: StreamOptions) {
  const snapshot = readSnapshot(connection.digest);
  if (!snapshot) {
    const isRejected = isKeyRejection(lastFailure(connection));
    throw new Refusal(isRejected ? requestText.noModelListForKey : requestText.noModelList);
  }
  const sending = PROTOCOLS.find(({ api }) => api === model.api)?.sending;
  // Without a known protocol there is no other ID than the one OMP shows.
  const modelId = sending?.modelId(model, options) ?? model.id;
  const row = Object.hasOwn(snapshot.rows, modelId) ? snapshot.rows[modelId] : undefined;
  if (!row) throw new Refusal(requestText.modelNotListed);
  if (!sending || row.api !== model.api) throw new Refusal(requestText.otherProtocol);
  return { sending, modelId, row };
}
