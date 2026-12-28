import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { type Connection, requireConnection } from "../connection/current.ts";
import { Refusal } from "../refusal.ts";
import { connectionText } from "../text/connection.ts";

/** Every header in which OMP's adapters and searches send a key. */
export const KEY_HEADERS = ["authorization", "x-api-key", "x-goog-api-key", "cf-aig-authorization"];

/** Throws if `key` must not be sent to `target`. Called right before each request. */
export type Permit = (target: URL, key: string) => void;

/**
 * Wrap a fetch so that no key leaves without `permit`. Requests with a key never follow a redirect: the 3xx
 * response goes back to the caller. Requests without a key pass unchanged.
 */
export function guardedFetch(fetch: FetchImpl, permit: Permit): FetchImpl {
  return async (input, init) => {
    const request = input instanceof Request ? input : undefined;
    const headers = new Headers(init?.headers ?? request?.headers);
    const keys = KEY_HEADERS.map((name) => headers.get(name)).filter((value) => value !== null);
    if (keys.length === 0) return fetch(input, init);

    const target = new URL(request?.url ?? String(input));
    for (const value of keys) permit(target, value.replace(/^Bearer\s+/i, ""));
    return fetch(input, { ...init, redirect: "manual" });
  };
}

/**
 * For everything after a sign-in. Compares with the connection at the start of the operation, so that a late
 * request of an old operation goes neither to the old address nor to the new one.
 */
export function sameConnection(started: Connection): Permit {
  return (target, key) => {
    requireUnchanged(started, key);
    requireBelow(started.root, target);
  };
}

/** Throws if `key` or the address is no longer what it was at the start of the operation. */
export function requireUnchanged(started: Connection, key: string | undefined): void {
  if (requireConnection(key).digest !== started.digest) {
    throw new Refusal(connectionText.changedDuringRequest);
  }
}

/** For checking an address and key that are not saved yet. */
export function candidateOnly(root: string, candidateKey: string): Permit {
  return (target, key) => {
    if (key !== candidateKey) throw new Refusal(connectionText.otherAddress);
    requireBelow(root, target);
  };
}

function requireBelow(root: string, target: URL): void {
  const { origin, pathname } = new URL(root);
  const prefix = pathname.endsWith("/") ? pathname : `${pathname}/`;
  if (target.origin !== origin || !target.pathname.startsWith(prefix) || hidesDotSegments(target.pathname)) {
    throw new Refusal(connectionText.otherAddress);
  }
}

/**
 * A URL resolves `..` but keeps `..%2f` as part of a name. A reverse proxy can decode the path before it
 * chooses a service, and several in a row can do so more than once. An encoded slash alone is fine: model IDs
 * contain slashes.
 */
function hidesDotSegments(pathname: string): boolean {
  let path = pathname;
  for (let before = ""; path !== before; ) {
    before = path;
    path = path.replace(/%([0-9a-f]{2})/gi, (_match, hex) => String.fromCharCode(Number.parseInt(hex, 16)));
  }
  return path.split(/[\\/]/).some((segment) => segment === "." || segment === "..");
}
