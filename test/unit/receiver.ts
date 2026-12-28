import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { listen } from "../bench/http.ts";

/** Written out here and not taken from the extension, so that a header missing there shows up in a test. */
export const KEY_HEADERS = ["authorization", "x-api-key", "x-goog-api-key", "cf-aig-authorization"];

export interface Arrival {
  /** As it was on the wire, before anything decodes or shortens it. */
  path: string;
  /** Key headers by lower-case name. */
  keys: Record<string, string>;
}

export interface ReceiverOptions {
  /** Serve HTTPS with this certificate. */
  tls?: { cert: string; key: string };
  /** The default is an empty 200. */
  answer?(request: IncomingMessage, response: ServerResponse): unknown;
}

export interface Receiver extends AsyncDisposable {
  port: number;
  url: string;
  arrivals: Arrival[];
}

/** A server on loopback that writes down which keys arrived where. */
export async function startReceiver({ tls, answer }: ReceiverOptions = {}): Promise<Receiver> {
  const arrivals: Arrival[] = [];
  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    const { url = "", headers } = request;
    const keys = KEY_HEADERS.filter((name) => headers[name] !== undefined);
    arrivals.push({ path: url, keys: Object.fromEntries(keys.map((name) => [name, String(headers[name])])) });
    request.resume();
    await answer?.(request, response);
    if (!response.writableEnded) response.end();
  };
  const listener = await listen(tls ? createTlsServer(tls, handle) : createServer(handle));
  return {
    port: listener.port,
    url: `${tls ? "https" : "http"}://127.0.0.1:${listener.port}`,
    arrivals,
    [Symbol.asyncDispose]: () => listener[Symbol.asyncDispose](),
  };
}
