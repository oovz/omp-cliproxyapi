import type { Api, FetchImpl, Model, StreamOptions } from "@oh-my-pi/pi-ai/types";
import { transportFetch } from "@oh-my-pi/pi-ai/utils/transport-fetch";
import type { Connection } from "../connection/current.ts";
import { guardedFetch, KEY_HEADERS, requireUnchanged, sameConnection } from "../http/guarded-fetch.ts";
import { announced } from "../notices.ts";
import type { Outgoing } from "../protocols/protocol.ts";
import { observedFetch } from "./observed-fetch.ts";

/** Copy the options of a request and add what all protocols have in common. */
export function requestOptions(
  model: Model<Api>,
  options: StreamOptions,
  connection: Connection,
): Outgoing["options"] {
  return {
    ...options,
    headers: withoutKeys(options.headers),
    fetch: checkedFetch(model, options.fetch, connection, options.apiKey),
    // A WebSocket does not pass `fetch`. The adapter opens it, or sends on an open one, right after this
    // callback, which can take any time because extensions of the user run in it. So the connection is
    // checked again here. The address needs no check of its own: it was built from the connection, and the
    // handshake follows no redirect.
    async onPayload(...payload) {
      const replacement = await options.onPayload?.(...payload);
      try {
        requireUnchanged(connection, options.apiKey);
      } catch (error) {
        throw announced(error);
      }
      return replacement;
    },
    // OMP's adapters repeat a request after a broken stream or an empty reply. It may already have been
    // charged or have had an effect, so repeating is left to OMP's session, where the user controls it.
    // Throwing from `fetch` is no way to prevent it: that hides the original error and leads to more attempts.
    maxHttpAttempts: options.maxHttpAttempts ?? 1,
    acceptEmptyResponse: options.acceptEmptyResponse ?? true,
  };
}

/**
 * A `fetch` that checks the connection before every request. For messages OMP passes one that already has its
 * proxy and certificate settings, which comes back unchanged here. For searches it passes none.
 */
export const checkedFetch = (
  model: Model<Api>,
  fetch: FetchImpl | undefined,
  connection: Connection,
  key: string | undefined,
): FetchImpl => observedFetch(guardedFetch(transportFetch(model, fetch), sameConnection(connection), key));

/** Headers from model settings must not replace or accompany the key that was checked. */
export function withoutKeys(headers: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!headers) return undefined;
  return Object.fromEntries(
    Object.entries(headers).filter(([name]) => !KEY_HEADERS.includes(name.toLowerCase())),
  );
}
