import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { Duplex } from "node:stream";
import { acceptance, MessageReader, rawHead, serverMessage } from "../bench/frames.ts";
import { listen } from "../bench/http.ts";

/** Written out here and not taken from the extension, so that a header missing there shows up in a test. */
export const KEY_HEADERS = ["authorization", "x-api-key", "x-goog-api-key", "cf-aig-authorization"];

export interface Arrival {
  /** As it was on the wire, before anything decodes or shortens it. */
  path: string;
  /** Key headers by lower-case name. */
  keys: Record<string, string>;
  /** Set for the handshake of a WebSocket. */
  upgrade?: true;
}

/** How to answer the handshake of a WebSocket: like any request, or by accepting it. */
export class Handshake {
  writableEnded = false;
  #status = 200;
  #headers: Record<string, string> = {};

  constructor(
    readonly request: IncomingMessage,
    readonly socket: Duplex,
  ) {
    socket.on("error", () => socket.destroy());
  }

  writeHead(status: number, headers: Record<string, string> = {}): this {
    this.#status = status;
    this.#headers = headers;
    return this;
  }

  end(body = ""): void {
    this.writableEnded = true;
    const length = Buffer.byteLength(body);
    const headers = { ...this.#headers, "content-length": length, connection: "close" };
    this.socket.end(rawHead(this.#status, headers) + body);
  }

  /** Open the WebSocket and answer each message with the events that `reply` returns. */
  accept(reply: (text: string) => object[]): void {
    this.writableEnded = true;
    const { socket, request } = this;
    socket.write(acceptance(String(request.headers["sec-websocket-key"])));
    const reader = new MessageReader((text) => {
      for (const event of reply(text)) socket.write(serverMessage(JSON.stringify(event)));
    });
    socket.on("data", (chunk: Buffer) => reader.push(chunk));
  }
}

export interface ReceiverOptions {
  /** Serve HTTPS with this certificate. */
  tls?: { cert: string; key: string };
  /** The default is an empty 200. */
  answer?(request: IncomingMessage, response: ServerResponse | Handshake): unknown;
}

export interface Receiver extends AsyncDisposable {
  port: number;
  url: string;
  arrivals: Arrival[];
}

/** A server on loopback that writes down which keys arrived where. */
export async function startReceiver({ tls, answer }: ReceiverOptions = {}): Promise<Receiver> {
  const arrivals: Arrival[] = [];
  const handle = async (request: IncomingMessage, response: ServerResponse | Handshake) => {
    const { url = "", headers } = request;
    const keys = KEY_HEADERS.filter((name) => headers[name] !== undefined);
    arrivals.push({
      path: url,
      keys: Object.fromEntries(keys.map((name) => [name, String(headers[name])])),
      ...(response instanceof Handshake ? { upgrade: true } : {}),
    });
    request.resume();
    await answer?.(request, response);
    if (!response.writableEnded) response.end();
  };
  const server = tls ? createTlsServer(tls, handle) : createServer(handle);
  server.on("upgrade", (request, socket) => handle(request, new Handshake(request, socket)));
  const listener = await listen(server);
  return {
    port: listener.port,
    url: `${tls ? "https" : "http"}://127.0.0.1:${listener.port}`,
    arrivals,
    [Symbol.asyncDispose]: () => listener[Symbol.asyncDispose](),
  };
}
