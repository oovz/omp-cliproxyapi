import { type Connection, requireConnection, routingMode } from "../connection/current.ts";
import { sameConnection } from "../http/guarded-fetch.ts";
import { processState } from "../process-state.ts";
import { readConfig } from "../profile/config.ts";
import { withProfileLock } from "../profile/files.ts";
import { Refusal } from "../refusal.ts";
import { catalogText } from "../text/catalog.ts";
import { describeCatalogs, type ModelRow } from "./models.ts";
import { type Catalogs, fetchCatalogs, isKeyRejection } from "./request.ts";
import { deleteSnapshot, readSnapshot, type Snapshot, writeSnapshot } from "./snapshot.ts";

export type RefreshResult = { models: number } | { error: unknown };

/** Told once what the refresh after a sign-in brought. */
export type RefreshReport = (result: RefreshResult, connection: Connection) => void;

interface Prepared {
  id: string;
  catalogs: Catalogs;
  report: RefreshReport;
}

/** OMP refreshes right after a sign-in. Catalogs older than this were left behind by one that it did not finish. */
const PREPARED_FOR_MS = 30_000;

const state = processState("refresh", () => ({
  /** By connection and mode. A second refresh joins the first. */
  running: new Map<string, Promise<ModelRow[]>>(),
  prepared: undefined as Prepared | undefined,
  /** What this process published last. */
  published: undefined as { snapshot: Snapshot; models: ModelRow[] } | undefined,
}));

const refreshId = ({ digest, mode }: Connection) => `${digest}/${mode}`;

/**
 * Hand over catalogs that were just fetched to verify a connection. OMP starts a refresh after every
 * sign-in, and that one uses them in place of another request. Call it before the connection is saved,
 * because any session can start that refresh from then on. The result takes everything back if saving fails.
 */
export function prepareRefresh(
  connection: Connection,
  catalogs: Catalogs,
  report: RefreshReport,
): () => void {
  const prepared: Prepared = { id: refreshId(connection), catalogs, report };
  state.prepared = prepared;
  return () => {
    // A refresh may have taken it already.
    prepared.report = () => {};
    if (state.prepared === prepared) state.prepared = undefined;
  };
}

function takePrepared(connection: Connection): Prepared | undefined {
  const { prepared } = state;
  if (prepared?.id !== refreshId(connection)) return undefined;
  state.prepared = undefined;
  return Date.now() - Date.parse(prepared.catalogs.fetchedAt) < PREPARED_FOR_MS ? prepared : undefined;
}

/**
 * OMP's discovery callback. No key means no models and no request. Every failure throws, because OMP takes
 * an empty list for a successful answer and would drop the models it knows.
 */
export async function discoverModels(key: string | undefined): Promise<ModelRow[]> {
  if (!key) return [];
  const connection = requireConnection(key);
  const id = refreshId(connection);
  let running = state.running.get(id);
  if (!running) {
    running = refresh(connection, key).finally(() => state.running.delete(id));
    state.running.set(id, running);
  }
  return running;
}

async function refresh(connection: Connection, key: string): Promise<ModelRow[]> {
  const prepared = takePrepared(connection);
  try {
    const models =
      (prepared && (await publish(connection, prepared.catalogs, { onlyFirst: true }))) ??
      (await publish(connection, await fetchCatalogs(connection, key, sameConnection(connection))));
    prepared?.report({ models: models.length }, connection);
    return models;
  } catch (error) {
    // Other failures keep the last snapshot in use. A rejected key must not live on through it.
    if (isKeyRejection(error)) await whileCurrent(connection, deleteSnapshot);
    prepared?.report({ error }, connection);
    throw error;
  }
}

/** With `onlyFirst`, a connection that already has a list keeps it, and the result is undefined. */
function publish(connection: Connection, catalogs: Catalogs): Promise<ModelRow[]>;
function publish(
  connection: Connection,
  catalogs: Catalogs,
  options: { onlyFirst: true },
): Promise<ModelRow[] | undefined>;
async function publish(connection: Connection, catalogs: Catalogs, { onlyFirst = false } = {}) {
  const { digest, mode } = connection;
  const { models, rows } = describeCatalogs(catalogs);
  const snapshot = { digest, mode, fetchedAt: catalogs.fetchedAt, rows };
  let keptOther = false;
  const current = await whileCurrent(connection, async () => {
    // Every sign-in has a digest of its own, so a list that is already there was fetched after it.
    keptOther = onlyFirst && readSnapshot(digest) !== undefined;
    if (keptOther) return;
    await writeSnapshot(snapshot);
    state.published = { snapshot, models };
  });
  if (current) return keptOther ? undefined : models;

  // Another change won. OMP still puts what is returned here into its list, so it must fit the new state.
  // Compared as a whole, because another process can publish another list with the same time.
  const { binding } = readConfig();
  const { published } = state;
  if (binding && published && Bun.deepEquals(readSnapshot(binding.digest), published.snapshot)) {
    return published.models;
  }
  throw new Refusal(catalogText.superseded);
}

/** Run `action` under the lock, but only if neither the connection nor the mode has changed. */
function whileCurrent({ digest, mode }: Connection, action: () => Promise<void>): Promise<boolean> {
  return withProfileLock(async () => {
    const config = readConfig();
    if (config.binding?.digest !== digest || routingMode(config) !== mode) return false;
    await action();
    return true;
  });
}
