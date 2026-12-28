import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { parseAddress } from "../connection/address.ts";
import { Refusal } from "../refusal.ts";
import { profileText } from "../text/profile.ts";
import type { Binding } from "./binding.ts";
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
    throw damaged(String(error));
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

function isBinding(value: unknown): value is Binding {
  const { salt, digest } = (value ?? {}) as Partial<Binding>;
  return typeof salt === "string" && typeof digest === "string";
}

const damaged = (reason: string) => new Refusal(profileText.damagedConfig(profileFile.config(), reason));
