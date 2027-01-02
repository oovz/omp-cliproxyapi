import { type Connection, requireConnection, routingMode } from "../connection/current.ts";
import { sameConnection } from "../http/guarded-fetch.ts";
import { notify } from "../notices.ts";
import { processState } from "../process-state.ts";
import { type Config, configRevision, readConfig } from "../profile/config.ts";
import { withProfileLock } from "../profile/files.ts";
import { explain, Refusal } from "../refusal.ts";
import { catalogText } from "../text/catalog.ts";
import { describeCatalogs, type ModelRow } from "./models.ts";
import { type Catalogs, fetchCatalogs, isKeyRejection } from "./request.ts";
import {
  acceptKey,
  currentSnapshot,
  deleteSnapshot,
  readSnapshot,
  rejection,
  rejectKey,
  type Snapshot,
  writeSnapshot,
} from "./snapshot.ts";

export type RefreshResult = { models: number; blocked?: number } | { error: unknown };

/** Told once what the refresh after a sign-in brought. */
export type RefreshReport = (result: RefreshResult, connection: Connection) => void;

interface Prepared {
  id: string;
  catalogs: Catalogs;
  report: RefreshReport;
}

interface Published {
  root: string;
  snapshot: Snapshot;
  models: ModelRow[];
}

/** OMP refreshes right after a sign-in or a change of routing. Catalogs older than this were left behind by one that it did not finish. */
const PREPARED_FOR_MS = 30_000;

const state = processState("refresh", () => ({
  /** By connection and mode. A second refresh joins the first. */
  running: new Map<string, Promise<ModelRow[]>>(),
  rejections: 0,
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
  return rejection(digest) ?? (connection?.digest === digest && connection.mode === mode ? error : undefined);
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
  if (!published || !Bun.deepEquals(currentSnapshot(), published.snapshot)) return;
  return published.root === readConfig().baseUrl ? published : undefined;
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
  const operation = beginRefresh(connection);
  const id = `${refreshId(connection)}/${operation.revision}/${operation.rejections}`;
  const { repeated } = state;
  state.repeated = undefined;
  if (!state.prepared && repeated && repeated === currentPublished()) return repeated.models;
  let running = state.running.get(id);
  if (!running) {
    running = refresh(operation, key).finally(() => state.running.delete(id));
    state.running.set(id, running);
  }
  return running;
}

export interface Refresh extends Connection {
  revision: number;
  rejections: number;
}

export const beginRefresh = (connection: Connection): Refresh => ({
  ...connection,
  revision: configRevision(),
  rejections: state.rejections,
});

async function refresh(connection: Refresh, key: string): Promise<ModelRow[]> {
  const prepared = takePrepared(connection);
  try {
    const models =
      (prepared && (await publish(connection, prepared.catalogs, true))) ??
      (await publish(
        connection,
        await fetchCatalogs(connection, key, sameConnection(connection, "catalog")),
        false,
      ));
    if (models && isCurrent(connection)) {
      prepared?.report({ models: models.length }, connection);
      return models;
    }
  } catch (error) {
    if (isKeyRejection(error)) await stopAfterRejection(connection, error);
    if (isCurrent(connection)) {
      if (!isKeyRejection(error)) state.failure = { connection, error };
      if (prepared) prepared.report({ error }, connection);
      else announceStop(connection, error);
      throw error;
    }
  }
  // Success and failure alike: OMP still uses the callback result after a competing change.
  const published = currentPublished();
  if (published) return published.models;
  throw new Refusal(catalogText.superseded);
}

/**
 * CLIProxyAPI rejected the key while a list was fetched. Other failures keep the last snapshot in use, but a
 * rejected key must not live on through it.
 */
export async function stopAfterRejection(connection: Refresh, error: unknown): Promise<void> {
  if (!isCurrent(connection)) return;
  rejectKey(connection.digest, error);
  // An earlier successful response that is still in flight is not a revalidation.
  connection.rejections = ++state.rejections;
  state.prepared = undefined;
  try {
    await withProfileLock(async () => {
      if (isCurrent(connection) && rejection(connection.digest) === error) await deleteSnapshot();
    });
  } catch {
    // Cleanup is best effort. The original rejection still explains why sending stopped.
  }
}

/**
 * OMP refreshes by itself and shows no failure. While there still is a list, `/cpa status` is the place for it.
 * Without one nothing works any more, and the user has to know why.
 */
function announceStop(connection: Connection, error: unknown): void {
  if (state.quiet > 0 || readSnapshot(connection.digest)) return;
  notify(catalogText.refreshFailed(explain(error), "none"));
}

async function publish(connection: Refresh, catalogs: Catalogs, prepared: boolean) {
  const { digest, mode, root } = connection;
  const { models, rows } = describeCatalogs(catalogs);
  const snapshot = { digest, mode, fetchedAt: catalogs.fetchedAt, rows };
  return withProfileLock(async () => {
    if (!isCurrent(connection)) throw new Refusal(catalogText.superseded);
    acceptKey(digest);
    // A different process may have refreshed since this handoff was prepared. Fetch again then.
    const saved = prepared ? readSnapshot(digest) : undefined;
    if (saved?.mode === mode && saved.fetchedAt > catalogs.fetchedAt) return;
    await writeSnapshot(snapshot);
    state.published = { root, snapshot, models };
    state.failure = undefined;
    return models;
  });
}

/** Whether the settings still name this connection and this mode. */
export const fits = ({ digest, root, mode }: Connection, config: Config) =>
  config.baseUrl === root && config.binding?.digest === digest && routingMode(config) === mode;

export function isCurrent(connection: Refresh): boolean {
  try {
    return (
      connection.revision === configRevision() &&
      connection.rejections === state.rejections &&
      fits(connection, readConfig())
    );
  } catch {
    // Damaged settings belong to no connection.
    return false;
  }
}
