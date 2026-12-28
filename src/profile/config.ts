import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename } from "node:path";
import { parseAddress } from "../connection/address.ts";
import { Refusal } from "../refusal.ts";
import { profileText } from "../text/profile.ts";
import { type Binding, isBinding } from "./binding.ts";
import { profileFile, replaceFile } from "./files.ts";

export interface Config {
  /** Service root, without `/v1` of the protocol paths and without a slash at the end. */
  baseUrl: string;
  routeByModelFamily: boolean;
  /** Proof of the key that was verified together with `baseUrl`. Missing until the first sign-in. */
  binding?: Binding;
}

const DEFAULTS: Config = { baseUrl: "http://127.0.0.1:8317", routeByModelFamily: false };

/** Read the settings of the profile. Throws a Refusal if the file is damaged. */
export function readConfig(): Config {
  const raw = parse(readText()) ?? {};
  const { baseUrl = DEFAULTS.baseUrl, routeByModelFamily = DEFAULTS.routeByModelFamily, binding } = raw;
  if (typeof routeByModelFamily !== "boolean") throw damaged(profileText.badField("routeByModelFamily"));
  if (binding !== undefined && !isBinding(binding)) throw damaged(profileText.badField("binding"));
  return { baseUrl: root(baseUrl), routeByModelFamily, binding };
}

/** Whether the connection and the routing are still as they were read before. */
export const isUnchanged = (now: Config, before: Config): boolean =>
  Bun.deepEquals(now.binding, before.binding) && now.routeByModelFamily === before.routeByModelFamily;

/**
 * Change some settings and keep everything else in the file, unknown fields included.
 * Call it inside `withProfileLock`. The result puts the previous file back.
 */
export async function updateConfig(change: Partial<Config>): Promise<() => Promise<void>> {
  const path = profileFile.config();
  const before = readText();
  const next = { ...DEFAULTS, ...parse(before), ...change };
  await replaceFile(path, `${JSON.stringify(next, null, 2)}\n`);
  return () => (before === undefined ? rm(path, { force: true }) : replaceFile(path, before));
}

function readText(): string | undefined {
  try {
    return readFileSync(profileFile.config(), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw damaged(profileText.unreadable, profileText.unreadableBecause(String(error)));
  }
}

function parse(text: string | undefined): Record<string, unknown> | undefined {
  if (text === undefined) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw damaged(profileText.notJson);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw damaged(profileText.notObject);
  }
  return value as Record<string, unknown>;
}

function root(value: unknown): string {
  try {
    if (typeof value === "string") return parseAddress(value);
  } catch {}
  throw damaged(profileText.badField("baseUrl"));
}

/** `detail` is the reason for the user. It may contain text that the error must not. */
function damaged(reason: string, detail = reason): Refusal {
  const path = profileFile.config();
  return new Refusal(
    profileText.damagedConfig(profileText.inAgentDirectory(basename(path)), reason),
    profileText.damagedConfig(path, detail),
  );
}
