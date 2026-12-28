import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { processState } from "../process-state.ts";

/** Ties a key to a service root without giving the key away. */
export interface Binding {
  salt: string;
  digest: string;
}

/** The digest is slow on purpose and needed for every request, so results are kept, in memory only. */
const digests = processState("digests", () => new Map<string, string>());
const MAX_DIGESTS = 100;

/** Digests of changes that failed. If the undo failed too, their settings are still in the file. */
const revoked = processState("revoked", () => new Set<string>());

export function createBinding(root: string, key: string): Binding {
  const salt = randomBytes(16).toString("hex");
  return { salt, digest: digest(root, key, salt) };
}

/** Whether `createBinding` can have made this. Anything else is damage, not an unconfirmed key. */
export function isBinding(value: unknown): value is Binding {
  const { salt, digest } = (value ?? {}) as Partial<Binding>;
  if (typeof salt !== "string" || typeof digest !== "string") return false;
  return /^[0-9a-f]{32}$/.test(salt) && /^[0-9a-f]{64}$/.test(digest);
}

/** From now on nothing matches this binding in this process, even if it stays in the settings. */
export function revokeBinding(binding: Binding): void {
  revoked.add(binding.digest);
}

export function bindingMatches(binding: Binding, root: string, key: string): boolean {
  if (revoked.has(binding.digest)) return false;
  const expected = Buffer.from(binding.digest);
  const actual = Buffer.from(digest(root, key, binding.salt));
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function digest(root: string, key: string, salt: string): string {
  const id = JSON.stringify([root, key, salt]);
  let result = digests.get(id);
  if (result === undefined) {
    result = scryptSync(key, `${salt}\0${root}`, 32).toString("hex");
    if (digests.size >= MAX_DIGESTS) digests.clear();
    digests.set(id, result);
  }
  return result;
}
