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

export function createBinding(root: string, key: string): Binding {
  const salt = randomBytes(16).toString("hex");
  return { salt, digest: digest(root, key, salt) };
}

export function bindingMatches(binding: Binding, root: string, key: string): boolean {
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
