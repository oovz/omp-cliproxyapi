import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { rejection } from "../catalog/snapshot.ts";
import { type Connection, requireConnection } from "../connection/current.ts";
import { readConfig } from "../profile/config.ts";
import { Refusal } from "../refusal.ts";
import { connectionText } from "../text/connection.ts";
import { requestText } from "../text/request.ts";

/** Every header in which OMP's adapters and searches send a key. */
export const KEY_HEADERS = ["authorization", "x-api-key", "x-goog-api-key", "cf-aig-authorization"];

/** Throws if `key` must not be sent to `target`. Called right before each request. */
export type Permit = (target: URL, key: string) => void;

/**
 * Wrap a fetch so that no key leaves without `permit`. Requests with a key never follow a redirect: the 3xx
 * response goes back to the caller. Requests without a key pass unchanged.
 */
export function guardedFetch(fetch: FetchImpl, permit: Permit, key: string | undefined): FetchImpl {
  return async (input, init) => {
    const request = input instanceof Request ? input : undefined;
    const headers = new Headers(init?.headers ?? request?.headers);
    const url = request?.url ?? String(input);
    let target: URL | undefined;
    for (const name of KEY_HEADERS) {
      const value = headers.get(name);
      if (value === null) continue;
      target ??= new URL(url);
      permit(target, value.replace(/^Bearer\s+/i, ""));
    }
    // A future adapter could use another header or a URL parameter. Keyless source-link requests
    // (notably Google's HEAD) still pass through unchanged.
    if (!target) {
      if (!key || !containsKey(url, headers, key)) return fetch(input, init);
      permit(new URL(url), key);
    }
    return fetch(input, { ...init, redirect: "manual" });
  };
}

function containsKey(url: string, headers: Headers, key: string): boolean {
  for (const value of headers.values()) if (value.includes(key)) return true;
  return url.includes(key) || (url.includes("%") && decodeBytes(url).includes(key));
}

/**
 * For everything after a sign-in. Compares with the connection at the start of the operation, so that a late
 * request of an old operation goes neither to the old address nor to the new one.
 */
export function sameConnection(started: Connection, purpose: "inference" | "catalog" = "inference"): Permit {
  return (target, key) => {
    requireUnchanged(started, key, purpose);
    requireBelow(started.root, target);
  };
}

/** Throws if `key` or the address is no longer what it was at the start of the operation. */
export function requireUnchanged(
  started: Connection,
  key: string | undefined,
  purpose: "inference" | "catalog" = "inference",
): void {
  const config = readConfig();
  if (config.binding && config.binding.digest !== started.digest) {
    throw new Refusal(connectionText.changedDuringRequest);
  }
  requireConnection(key, config);
  if (purpose === "inference" && rejection(started.digest)) throw new Refusal(requestText.noModelListForKey);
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
    path = decodeBytes(path);
  }
  return path.split(/[\\/]/).some((segment) => segment === "." || segment === "..");
}

const decodeBytes = (text: string) =>
  text.replace(/%([0-9a-f]{2})/gi, (_match, hex) => String.fromCharCode(Number.parseInt(hex, 16)));
