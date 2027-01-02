import type { Api, Model } from "@oh-my-pi/pi-ai/types";
import { PROTOCOLS } from "../catalog/models.ts";
import { readSnapshot, rejection, type Snapshot, type SnapshotRow } from "../catalog/snapshot.ts";
import type { Connection } from "../connection/current.ts";
import type { Protocol, Sending } from "../protocols/protocol.ts";
import { Refusal } from "../refusal.ts";
import { requestText } from "../text/request.ts";

interface Route {
  protocol: Protocol;
  modelId: string;
  row: SnapshotRow;
  issue?: never;
}

/** Only a usable route exposes a row. The host's cached model can be older than the snapshot. */
export type Resolution = Route | { issue: "noList" | "gone" | "changed"; modelId: string; row?: never };

export function resolveRoute(
  snapshot: Snapshot | undefined,
  model: Model<Api>,
  realId: (sending: Sending) => string,
): Resolution {
  const protocol = PROTOCOLS.find(({ api }) => api === model.api);
  const modelId = protocol ? realId(protocol.sending) : model.id;
  if (!snapshot) return { issue: "noList", modelId };
  const row = Object.hasOwn(snapshot.rows, modelId) ? snapshot.rows[modelId] : undefined;
  if (!row) return { issue: "gone", modelId };
  if (!protocol || row.api !== model.api) return { issue: "changed", modelId };
  return { protocol, modelId, row };
}

export function requireRoute(
  connection: Connection,
  model: Model<Api>,
  realId: (sending: Sending) => string,
) {
  const snapshot = readSnapshot(connection.digest);
  if (!snapshot && rejection(connection.digest)) throw new Refusal(requestText.noModelListForKey);
  const route = resolveRoute(snapshot, model, realId);
  switch (route.issue) {
    case "noList":
      throw new Refusal(requestText.noModelList);
    case "gone":
      throw new Refusal(requestText.modelNotListed);
    case "changed":
      throw new Refusal(requestText.otherProtocol);
    default:
      return { sending: route.protocol.sending, modelId: route.modelId, row: route.row };
  }
}
