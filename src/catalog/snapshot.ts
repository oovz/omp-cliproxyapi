import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import type { RoutingMode } from "../connection/current.ts";
import { processState } from "../process-state.ts";
import { readConfig } from "../profile/config.ts";
import { profileFile, replaceFile } from "../profile/files.ts";
import { Refusal } from "../refusal.ts";
import type { Announced } from "./announced.ts";
import { areFlags, type Flags } from "./flags.ts";

/** What must be known to send a request to a model. */
export type SnapshotRow = { api: string } & Flags & {
    /**
     * For the comparison in the status only. Its content is not checked here, because a damaged one must not
     * make the snapshot unusable. Read it with `validAnnounced`.
     */
    announced?: Announced;
  };

/** By full model ID. */
export type SnapshotRows = Record<string, SnapshotRow>;

/** The result of the last successful refresh. Without it nothing is sent, whatever OMP has in its own cache. */
export interface Snapshot {
  /** Digest of the connection it belongs to. A snapshot of another connection counts as missing. */
  digest: string;
  mode: RoutingMode;
  fetchedAt: string;
  rows: SnapshotRows;
}

// Refusing the snapshot cannot depend on whether we can lock the profile or remove the file.
const refusals = processState("rejected", () => new Map<string, unknown>());
export const rejection = (digest: string) => refusals.get(digest);

export function rejectKey(digest: string, error: unknown): void {
  refusals.set(digest, error);
}

/** The snapshot of this connection, or undefined if there is none or it cannot be used. */
export function readSnapshot(digest: string): Snapshot | undefined {
  if (refusals.has(digest)) return undefined;
  try {
    const value = JSON.parse(readFileSync(profileFile.snapshot(), "utf8"));
    return isSnapshot(value) && value.digest === digest ? value : undefined;
  } catch {
    return undefined;
  }
}

/** The snapshot of the connection in the settings. Undefined as well if the settings are damaged. */
export function currentSnapshot(): Snapshot | undefined {
  try {
    const { binding } = readConfig();
    return binding && readSnapshot(binding.digest);
  } catch (error) {
    if (error instanceof Refusal) return undefined;
    throw error;
  }
}

/** Call it inside `withProfileLock`. */
export function writeSnapshot(snapshot: Snapshot): Promise<void> {
  return replaceFile(profileFile.snapshot(), `${JSON.stringify(snapshot, null, 2)}\n`);
}

export function acceptKey(digest: string): void {
  refusals.delete(digest);
}

/** Call it inside `withProfileLock`. */
export function deleteSnapshot(): Promise<void> {
  return rm(profileFile.snapshot(), { force: true });
}

function isSnapshot(value: unknown): value is Snapshot {
  const { digest, mode, fetchedAt, rows } = (value ?? {}) as Partial<Snapshot>;
  return (
    typeof digest === "string" &&
    (mode === "default" || mode === "family") &&
    typeof fetchedAt === "string" &&
    typeof rows === "object" &&
    rows !== null &&
    Object.values(rows).every((row) => typeof row?.api === "string" && areFlags(row))
  );
}
