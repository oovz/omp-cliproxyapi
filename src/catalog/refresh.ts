import { type Connection, requireConnection, routingMode } from "../connection/current.ts";
import { sameConnection } from "../http/guarded-fetch.ts";
import { notify } from "../notices.ts";
import { processState } from "../process-state.ts";
import { type Config, readConfig } from "../profile/config.ts";
import { withProfileLock } from "../profile/files.ts";
import { explain, Refusal } from "../refusal.ts";
import { catalogText } from "../text/catalog.ts";
import { describeCatalogs, type ModelRow } from "./models.ts";
import { type Catalogs, fetchCatalogs, isKeyRejection } from "./request.ts";
import { currentSnapshot, deleteSnapshot, readSnapshot, type Snapshot, writeSnapshot } from "./snapshot.ts";

export type RefreshResult = { models: number } | { error: unknown };

/** Told once what the refresh after a sign-in brought. */
export type RefreshReport = (result: RefreshResult, connection: Connection) => void;

interface Prepared {
  id: string;
  catalogs: Catalogs;
  report: RefreshReport;
}

interface Published {
  snapshot: Snapshot;
  models: ModelRow[];
}

/** OMP refreshes right after a sign-in or a change of routing. Catalogs older than this were left behind by one that it did not finish. */
const PREPARED_FOR_MS = 30_000;

const state = processState("refresh", () => ({
  /** By connection and mode. A second refresh joins the first. */
  running: new Map<string, Promise<ModelRow[]>>(),
  prepared: undefined as Prepared | undefined,
  /** What this process published last. */
  published: undefined as Published | undefined,
  /** The answer to the next refresh, in place of a request. */
  repeated: undefined as Published | undefined,
  /** Why the last refresh of this connection failed. Undefined if it did not. */
  failure: undefined as { connection: Connection; error: unknown } | undefined,
  /** Running calls of `quietly`. */
  quiet: 0,
}));

const refreshId = ({ digest, mode }: Connection) => `${digest}/${mode}`;

/**
 * Hand over catalogs that were just fetched to verify a connection or to change its routing. The refresh that
 * follows uses them in place of another request. Call it before the settings are saved, because any session can
 * start that refresh from then on. The result takes everything back if saving fails.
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

/** Why the last refresh of this connection in this process failed, or undefined if it did not. */
export function lastFailure({ digest, mode }: Connection): unknown {
  const { connection, error } = state.failure ?? {};
  if (connection?.digest !== digest) return undefined;
  // A rejected key is rejected for both ways of routing.
  return connection.mode === mode || isKeyRejection(error) ? error : undefined;
}

/**
 * Give OMP the current list once more, without a request. `refresh` has to make OMP refresh this provider.
 * Does nothing and returns false if the list was published by another process.
 */
export async function repeatPublished(refresh: () => Promise<void>): Promise<boolean> {
  state.repeated = currentPublished();
  if (!state.repeated) return false;
  try {
    await refresh();
  } finally {
    state.repeated = undefined;
  }
  return true;
}

/**
 * What this process published last, if it still is the list of the current connection. Compared as a whole,
 * because another process can publish another list with the same time.
 */
function currentPublished(): Published | undefined {
  const { published } = state;
  return published && Bun.deepEquals(currentSnapshot(), published.snapshot) ? published : undefined;
}

/** Run something that refreshes and then tells the user itself how that went. */
export async function quietly(run: () => Promise<void>): Promise<void> {
  state.quiet += 1;
  try {
    await run();
  } finally {
    state.quiet -= 1;
  }
}

/**
 * OMP's discovery callback. No key means no models and no request. Every failure throws, because OMP takes
 * an empty list for a successful answer and would drop the models it knows.
 */
export async function discoverModels(key: string | undefined): Promise<ModelRow[]> {
  if (!key) return [];
  const connection = requireConnection(key);
  const { repeated } = state;
  state.repeated = undefined;
  if (repeated?.snapshot.digest === connection.digest) return repeated.models;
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
      (prepared && (await publish(connection, prepared.catalogs, { unlessNewer: true }))) ??
      (await publish(connection, await fetchCatalogs(connection, key, sameConnection(connection))));
    if (lastFailure(connection)) state.failure = undefined;
    prepared?.report({ models: models.length }, connection);
    return models;
  } catch (error) {
    if (isKeyRejection(error)) await stopAfterRejection(connection, error);
    // A late failure says nothing about the connection or the mode that replaced this one.
    else if (isCurrent(connection)) state.failure = { connection, error };
    if (prepared) prepared.report({ error }, connection);
    else announceStop(connection, error);
    throw error;
  }
}

/**
 * CLIProxyAPI rejected the key while a list was fetched. Other failures keep the last snapshot in use, but a
 * rejected key must not live on through it.
 */
export async function stopAfterRejection(connection: Connection, error: unknown): Promise<void> {
  await whileCurrent(connection, async () => {
    await deleteSnapshot();
    state.failure = { connection, error };
  });
}

/**
 * OMP refreshes by itself and shows no failure. While there still is a list, `/cpa status` is the place for it.
 * Without one nothing works any more, and the user has to know why.
 */
function announceStop(connection: Connection, error: unknown): void {
  if (state.quiet > 0 || !isCurrent(connection) || readSnapshot(connection.digest)) return;
  notify(catalogText.refreshFailed(explain(error), "none"));
}

/** With `unlessNewer`, a newer list for the same connection and mode stays, and the result is undefined. */
function publish(connection: Connection, catalogs: Catalogs): Promise<ModelRow[]>;
function publish(
  connection: Connection,
  catalogs: Catalogs,
  options: { unlessNewer: true },
): Promise<ModelRow[] | undefined>;
async function publish(connection: Connection, catalogs: Catalogs, { unlessNewer = false } = {}) {
  const { digest, mode } = connection;
  const { models, rows } = describeCatalogs(catalogs);
  const snapshot = { digest, mode, fetchedAt: catalogs.fetchedAt, rows };
  let keptOther = false;
  const current = await whileCurrent(connection, async () => {
    // Another process can have refreshed since these catalogs were fetched.
    const saved = unlessNewer ? readSnapshot(digest) : undefined;
    keptOther = saved?.mode === mode && saved.fetchedAt > catalogs.fetchedAt;
    if (keptOther) return;
    await writeSnapshot(snapshot);
    state.published = { snapshot, models };
  });
  if (current) return keptOther ? undefined : models;

  // Another change won. OMP still puts what is returned here into its list, so it must fit the new state.
  const published = currentPublished();
  if (published) return published.models;
  throw new Refusal(catalogText.superseded);
}

/** Run `action` under the lock, but only if neither the connection nor the mode has changed. */
function whileCurrent(connection: Connection, action: () => Promise<void>): Promise<boolean> {
  return withProfileLock(async () => {
    if (!fits(connection, readConfig())) return false;
    await action();
    return true;
  });
}

/** Whether the settings still name this connection and this mode. */
export const fits = ({ digest, mode }: Connection, config: Config) =>
  config.binding?.digest === digest && routingMode(config) === mode;

function isCurrent(connection: Connection): boolean {
  try {
    return fits(connection, readConfig());
  } catch {
    // Damaged settings belong to no connection.
    return false;
  }
}
