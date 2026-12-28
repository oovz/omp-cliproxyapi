import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { PROTOCOLS } from "../catalog/models.ts";
import { lastFailure } from "../catalog/refresh.ts";
import { readSnapshot } from "../catalog/snapshot.ts";
import { type Connection, usableConnection } from "../connection/current.ts";
import { PROVIDER_ID } from "../identity.ts";
import { explain } from "../refusal.ts";
import { protocolName } from "../text/protocol.ts";
import { statusText } from "../text/status.ts";
import type { StatusItem } from "./index.ts";

const { label, lastRefresh, list, none, notConnected, failed, count, using } = statusText.modelList;

export const modelListStatus: StatusItem = async (ctx) => {
  const connection = await connectionOf(ctx);
  // The status of the connection says what is wrong if there is none.
  if (!connection) return [statusText.line(label, notConnected)];
  const snapshot = readSnapshot(connection.digest);
  const state = snapshot
    ? list(Object.keys(snapshot.rows).length, new Date(snapshot.fetchedAt), snapshot.mode !== connection.mode)
    : none;
  const failure = lastFailure(connection);
  return [
    statusText.line(label, state),
    ...(failure === undefined ? [] : [statusText.line(lastRefresh, failed(explain(failure)))]),
  ];
};

/** How many models use each protocol, for what is really in use now. */
export const protocolCounts: StatusItem = async (ctx) => {
  const connection = await connectionOf(ctx);
  const rows = Object.values((connection && readSnapshot(connection.digest)?.rows) ?? {});
  return PROTOCOLS.flatMap(({ api }) => {
    const models = rows.filter((row) => row.api === api).length;
    return models === 0 ? [] : [statusText.line(using(protocolName(api)), count(models))];
  });
};

const connectionOf = async ({ modelRegistry }: ExtensionContext): Promise<Connection | undefined> =>
  usableConnection(await modelRegistry.authStorage.keys.peek(PROVIDER_ID));
