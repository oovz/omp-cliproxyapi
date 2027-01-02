import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { type Connection, type RoutingMode, usableConnection } from "../connection/current.ts";
import { sameConnection } from "../http/guarded-fetch.ts";
import { PROVIDER_ID } from "../identity.ts";
import { processState } from "../process-state.ts";
import { type Config, isUnchanged, readConfig, updateConfig } from "../profile/config.ts";
import { withProfileLock } from "../profile/files.ts";
import { explain, Refusal } from "../refusal.ts";
import { routingText } from "../text/routing.ts";
import { describeFailure, refreshModels } from "./main-session.ts";
import {
  beginRefresh,
  fits,
  isCurrent,
  prepareRefresh,
  type Refresh,
  stopAfterRejection,
} from "./refresh.ts";
import { type Catalogs, fetchCatalogs, isKeyRejection, OwnersMissing } from "./request.ts";
import { readSnapshot } from "./snapshot.ts";

type Context = Pick<ExtensionContext, "modelRegistry">;

/** One running change of routing. */
interface Change {
  /** Stops it, unless it has begun to save. Then it is carried through. */
  cancel(): void;
  /** Never rejects. */
  ended: Promise<unknown>;
}

const state = processState("routing", () => ({ latest: undefined as Change | undefined }));

/** What a running change needs to know about the command after it. */
interface Turn {
  signal: AbortSignal;
  /** From now on it cannot be cancelled any more. */
  beginSaving(): void;
}

/**
 * Change how models get their protocol, as a whole or not at all: the lists for the new setting are fetched
 * first, then the setting is saved, then the model list is replaced. The newest call wins. Returns false if
 * only the setting was saved, because there is no usable connection. Throws a Refusal that says what is in use now.
 */
export function switchRouting(ctx: Context, mode: RoutingMode): Promise<boolean> {
  const { latest: previous } = state;
  previous?.cancel();
  const cancelled = new AbortController();
  let isSaving = false;
  const run = async () => {
    await previous?.ended;
    cancelled.signal.throwIfAborted();
    return change(ctx, mode, {
      signal: cancelled.signal,
      beginSaving() {
        cancelled.signal.throwIfAborted();
        isSaving = true;
      },
    });
  };
  const result = run();
  state.latest = {
    cancel() {
      if (!isSaving) cancelled.abort(new Refusal(routingText.replaced));
    },
    ended: result.catch(() => {}),
  };
  return result;
}

async function change(ctx: Context, mode: RoutingMode, turn: Turn): Promise<boolean> {
  const from = readConfig();
  const key = await ctx.modelRegistry.authStorage.keys.peek(PROVIDER_ID);
  const connection = usableConnection(key);
  if (!key || !connection) {
    if (from.routeByModelFamily !== isFamily(mode)) await save(from, mode, turn);
    return false;
  }
  if (connection.mode === mode && readSnapshot(connection.digest)?.mode === mode) return true;

  const target = { ...connection, mode };
  const operation = beginRefresh(connection);
  const catalogs = await fetchFor(ctx, operation, target, key, turn.signal);
  // The refresh below uses these. Any session can start it as soon as the setting is saved.
  const withdraw = await save(from, mode, turn, () => {
    if (!isCurrent(operation)) throw new Refusal(routingText.changedMeanwhile);
    return prepareRefresh(target, catalogs, () => {});
  });
  // It can also throw, if the connection was changed at this very moment.
  const result = await refreshModels(ctx).catch((error: unknown) => ({ error }));
  withdraw?.();
  if ("error" in result) await settle(ctx, connection, target, catalogs, result.error);
  return true;
}

const isFamily = (mode: RoutingMode) => mode === "family";

/** Fetch what `target` needs. Until this has succeeded, nothing is changed. */
async function fetchFor(
  ctx: Context,
  operation: Refresh,
  target: Connection,
  key: string,
  signal: AbortSignal,
): Promise<Catalogs> {
  try {
    return await fetchCatalogs(target, key, sameConnection(operation, "catalog"), signal);
  } catch (error) {
    if (isKeyRejection(error)) await stopAfterRejection(operation, error);
    else signal.throwIfAborted();
    if (!isCurrent(operation)) throw new Refusal(routingText.notChanged(routingText.changedMeanwhile));
    const reason = error instanceof OwnersMissing ? new Refusal(routingText.noOwners(error.reason)) : error;
    throw new Refusal(routingText.notChanged(describeFailure(ctx, reason)));
  }
}

/**
 * Save the setting, unless anything changed since `from` was read. `prepare` runs right before that and returns
 * how to take back what it did.
 */
async function save(from: Config, mode: RoutingMode, turn: Turn, prepare?: () => () => void) {
  let withdraw: (() => void) | undefined;
  try {
    await withProfileLock(async () => {
      if (!isUnchanged(readConfig(), from)) throw new Refusal(routingText.changedMeanwhile);
      turn.beginSaving();
      withdraw = prepare?.();
      if (from.routeByModelFamily !== isFamily(mode)) {
        await updateConfig({ routeByModelFamily: isFamily(mode) });
      }
    }, turn.signal);
    return withdraw;
  } catch (error) {
    withdraw?.();
    turn.signal.throwIfAborted();
    throw new Refusal(routingText.notChanged(explain(error)));
  }
}

/** The setting was saved, but the refresh failed. Put the setting back if the model list is still the old one. */
async function settle(
  ctx: Context,
  previous: Connection,
  target: Connection,
  catalogs: Catalogs,
  error: unknown,
): Promise<never> {
  let isListNew = false;
  let isOwn = true;
  try {
    await withProfileLock(async () => {
      const snapshot = readSnapshot(target.digest);
      isListNew = snapshot?.mode === target.mode && snapshot.fetchedAt >= catalogs.fetchedAt;
      // Whoever changed the settings since then has decided about them.
      isOwn = fits(target, readConfig());
      if (isListNew || !isOwn || previous.mode === target.mode) return;
      await updateConfig({ routeByModelFamily: isFamily(previous.mode) });
    });
  } catch (undoError) {
    throw new Refusal(routingText.notRestored(isFamily(target.mode), explain(error), explain(undoError)));
  }
  const reason = describeFailure(ctx, error);
  if (!isOwn) throw new Refusal(reason);
  throw new Refusal(
    isListNew ? routingText.withoutList(isFamily(target.mode), reason) : routingText.notChanged(reason),
  );
}
