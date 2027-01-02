import { Refusal } from "../refusal.ts";
import { connectionText } from "../text/connection.ts";

/** Bring an address into the one form in which it is saved, shown and compared. Throws a Refusal. */
export function parseAddress(input: string): string {
  const text = input.trim();
  // The URL parser accepts and repairs a lot, such as "http:host" or a line break inside the host.
  if (!/^https?:\/\/[^/\\\s][^\s\\]*$/i.test(text) || !URL.canParse(text)) {
    throw new Refusal(connectionText.addressForm);
  }
  const url = new URL(text);
  if (url.username || url.password) throw new Refusal(connectionText.addressCredentials);
  if (/[?#]/.test(text)) throw new Refusal(connectionText.addressQuery);
  return withoutSlashes(url.origin + url.pathname);
}

/**
 * Service roots to try, in order, for the normalized address the user confirmed.
 * People paste the address with the `/v1` that other programs want, but `/v1` can also be a mount prefix.
 */
export function addressCandidates(root: string, current: string): [string, string] | [string] {
  if (root === current || !new URL(root).pathname.endsWith("/v1")) return [root];
  return [withoutSlashes(root.slice(0, -"/v1".length)), root];
}

const withoutSlashes = (address: string) => address.replace(/\/+$/, "");
