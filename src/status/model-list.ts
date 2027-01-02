import { PROTOCOLS } from "../catalog/models.ts";
import { explain } from "../refusal.ts";
import { protocolName } from "../text/protocol.ts";
import { statusText } from "../text/status.ts";
import type { StatusItem } from "./index.ts";

const { label, lastRefresh, list, none, notConnected, failed, count, using } = statusText.modelList;

export const modelListStatus: StatusItem = ({ connection, snapshot, failure }) => {
  // The status of the connection says what is wrong if there is none.
  if (!connection) return [statusText.line(label, notConnected)];
  const state = snapshot
    ? list(Object.keys(snapshot.rows).length, new Date(snapshot.fetchedAt), snapshot.mode !== connection.mode)
    : none;
  return [
    statusText.line(label, state),
    ...(failure === undefined ? [] : [statusText.line(lastRefresh, failed(explain(failure)))]),
  ];
};

/** How many models use each protocol, for what is really in use now. */
export const protocolCounts: StatusItem = ({ snapshot }) => {
  if (!snapshot) return [];
  const rows = Object.values(snapshot.rows);
  return PROTOCOLS.flatMap(({ api }) => {
    const models = rows.filter((row) => row.api === api).length;
    return models === 0 ? [] : [statusText.line(using(protocolName(api)), count(models))];
  });
};
