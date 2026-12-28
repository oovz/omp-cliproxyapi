import type { Api, Model } from "@oh-my-pi/pi-ai/types";
import { PROTOCOLS } from "../catalog/models.ts";
import { lastFailure } from "../catalog/refresh.ts";
import { isKeyRejection } from "../catalog/request.ts";
import { readSnapshot, type SnapshotRow } from "../catalog/snapshot.ts";
import type { Connection } from "../connection/current.ts";
import type { Sending } from "../protocols/protocol.ts";
import { Refusal } from "../refusal.ts";
import { requestText } from "../text/request.ts";

export interface Route {
  sending: Sending;
  /** The model that will really be asked. */
  modelId: string;
  /** What the last refresh said about it. */
  row: SnapshotRow;
}

/**
 * Find out how to send to the model that will really be asked. OMP keeps a model list of its own that can be
 * older or belong to another connection, so only the snapshot decides. Throws a Refusal.
 */
export function requireRoute(
  connection: Connection,
  model: Model<Api>,
  realId: (sending: Sending) => string,
): Route {
  const snapshot = readSnapshot(connection.digest);
  if (!snapshot) {
    const isRejected = isKeyRejection(lastFailure(connection));
    throw new Refusal(isRejected ? requestText.noModelListForKey : requestText.noModelList);
  }
  const sending = PROTOCOLS.find(({ api }) => api === model.api)?.sending;
  // Without a known protocol there is no other ID than the one OMP shows.
  const modelId = sending ? realId(sending) : model.id;
  const row = Object.hasOwn(snapshot.rows, modelId) ? snapshot.rows[modelId] : undefined;
  if (!row) throw new Refusal(requestText.modelNotListed);
  if (!sending || row.api !== model.api) throw new Refusal(requestText.otherProtocol);
  return { sending, modelId, row };
}
