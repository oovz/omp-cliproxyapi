import { prepareRefresh, type RefreshReport, type RefreshResult } from "../catalog/refresh.ts";
import { type Catalogs, fetchCatalogs, isKeyRejection, isNotFound } from "../catalog/request.ts";
import { candidateOnly } from "../http/guarded-fetch.ts";
import { PROVIDER_ID } from "../identity.ts";
import { announced } from "../notices.ts";
import { createBinding, revokeBinding } from "../profile/binding.ts";
import { type Config, isUnchanged, readConfig, updateConfig } from "../profile/config.ts";
import { withProfileLock } from "../profile/files.ts";
import { providerConflict } from "../profile/models-file.ts";
import { explain, Refusal } from "../refusal.ts";
import { connectionText } from "../text/connection.ts";
import { addressCandidates } from "./address.ts";
import { type AuthStorage, type Connection, routingMode, savedKey, usesRuntimeKey } from "./current.ts";

export interface Proposal {
  /** Result of `beginConnecting`. Nothing is saved if the settings no longer match it at the end. */
  from: Config;
  /** The normalized address shown before asking for the key. */
  address: string;
  /** Result of `parseKey`. */
  key: string;
  /** The key is the result of `savedKey`. Only the settings are written then. */
  keepsKey?: boolean;
  /** Where OMP keeps the key. */
  storage: AuthStorage;
  signal?: AbortSignal;
  /** With it, the refresh that follows uses the catalogs of the verification and reports here. */
  report?: RefreshReport;
}

/** Check, before asking the user anything, that a new connection could be used. Throws a Refusal. */
export function beginConnecting(storage: AuthStorage): Config {
  checkProvider();
  if (usesRuntimeKey(storage)) throw new Refusal(connectionText.runtimeKey);
  return readConfig();
}

/**
 * Verify an address and key together, then save both. Until the key is saved, any failure or
 * cancellation leaves the previous connection in use.
 */
export async function connect(proposal: Proposal): Promise<{ connection: Connection; catalogs: Catalogs }> {
  const { root, catalogs } = await verify(proposal);
  return { connection: await save(proposal, root, catalogs), catalogs };
}

/** What to tell the user once a connection is saved and the refresh after it has ended. */
export function describeConnected(root: string, result: RefreshResult): string {
  if ("models" in result) return connectionText.connected(root, result.models, result.blocked);
  return connectionText.connectedWithoutModels(root, explain(result.error));
}

function checkProvider(): void {
  const conflict = providerConflict();
  if (conflict) throw new Refusal(conflict);
}

async function verify({ from, address, key, signal }: Proposal) {
  const mode = routingMode(from);
  const errors: unknown[] = [];
  for (const root of addressCandidates(address, from.baseUrl)) {
    checkProvider();
    try {
      return { root, catalogs: await fetchCatalogs({ root, mode }, key, candidateOnly(root, key), signal) };
    } catch (error) {
      signal?.throwIfAborted();
      if (isKeyRejection(error)) throw error;
      errors.push(error);
    }
  }
  // A 404 usually only means that this candidate was the wrong guess.
  throw errors.find((error) => !isNotFound(error)) ?? errors[0];
}

function save(
  { from, key, keepsKey, storage, signal, report }: Proposal,
  root: string,
  catalogs: Catalogs,
): Promise<Connection> {
  return withProfileLock(async () => {
    // A logout or a second login need not touch our settings file.
    const lostLogin = keepsKey && (await savedKey(storage)) !== key;
    const now = beginConnecting(storage);
    if (lostLogin || !isUnchanged(now, from)) throw new Refusal(connectionText.changedMeanwhile);
    // Escape after the last question only aborts the signal. OMP would still save what a login returns.
    signal?.throwIfAborted();
    const binding = createBinding(root, key);
    const connection = { root, digest: binding.digest, mode: routingMode(now) };
    const withdraw = report && prepareRefresh(connection, catalogs, report);
    let restore: (() => Promise<void>) | undefined;
    try {
      // This order is safe if the process ends in between: the old key then does not match the new binding.
      restore = await updateConfig({ baseUrl: root, binding });
      signal?.throwIfAborted();
      // Replaces every saved login of the provider. OMP alone would add a row and later pick one of them.
      if (!keepsKey) await storage.credentials.set(PROVIDER_ID, { type: "api_key", key, source: "login" });
    } catch (error) {
      withdraw?.();
      // OMP can still have the same key as before, which would fit settings that could not be taken back.
      revokeBinding(binding);
      try {
        await restore?.();
      } catch (undoError) {
        const refusal = new Refusal(connectionText.notRestored(explain(error), explain(undoError)));
        // After Escape OMP does not show the error of a sign-in.
        throw signal?.aborted ? announced(refusal) : refusal;
      }
      signal?.throwIfAborted();
      throw new Refusal(connectionText.notSaved(explain(error)));
    }
    return connection;
  }, signal);
}
