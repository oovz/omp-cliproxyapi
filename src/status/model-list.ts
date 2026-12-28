import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { lastFailure } from "../catalog/refresh.ts";
import { readSnapshot } from "../catalog/snapshot.ts";
import { type Connection, requireConnection } from "../connection/current.ts";
import { PROVIDER_ID } from "../identity.ts";
import { explain, Refusal } from "../refusal.ts";
import { statusText } from "../text/status.ts";
import type { StatusItem } from "./index.ts";

const { label, lastRefresh, list, none, notConnected, failed } = statusText.modelList;

export const modelListStatus: StatusItem = async (ctx) => {
  const connection = await usableConnection(ctx);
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

/** The status of the connection says what is wrong if there is none. */
async function usableConnection({ modelRegistry }: ExtensionContext): Promise<Connection | undefined> {
  try {
    return requireConnection(await modelRegistry.authStorage.keys.peek(PROVIDER_ID));
  } catch (error) {
    if (error instanceof Refusal) return undefined;
    throw error;
  }
}
