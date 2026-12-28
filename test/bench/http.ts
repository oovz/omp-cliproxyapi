import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo, Server, Socket } from "node:net";

/** Milliseconds, or a promise the scenario settles when the wait should end. */
export type Delay = number | Promise<unknown>;

/** Waits, but gives up as soon as the caller disconnects. Returns whether the caller is still there. */
export async function waitWhileOpen(delay: Delay, response: ServerResponse): Promise<boolean> {
  if (response.destroyed) return false;
  const { promise: closed, resolve: close } = Promise.withResolvers<void>();
  response.once("close", close);
  let timer: NodeJS.Timeout | undefined;
  const elapsed =
    typeof delay === "number"
      ? new Promise<void>((resolve) => {
          timer = setTimeout(resolve, delay);
        })
      : delay;
  try {
    await Promise.race([elapsed, closed]);
  } finally {
    clearTimeout(timer);
    response.off("close", close);
  }
  return !response.destroyed;
}

export async function readAll(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks);
}

/** Sends what was written so far, then closes the connection without finishing the response. */
export function cutAfterFlush(response: ServerResponse): void {
  response.socket?.end();
}

export function sendBody(
  response: ServerResponse,
  status: number,
  headers: Record<string, string>,
  body: unknown,
): void {
  const verbatim = typeof body === "string";
  const payload = body === undefined ? "" : verbatim ? body : JSON.stringify(body);
  response.writeHead(status, {
    ...(body === undefined || verbatim ? {} : { "content-type": "application/json" }),
    ...headers,
  });
  response.end(payload);
}

export interface Listener extends AsyncDisposable {
  port: number;
}

/** Listens on an ephemeral loopback port. Disposal also drops open and upgraded connections. */
export async function listen(server: Server): Promise<Listener> {
  const sockets = new Set<Socket>();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    port: (server.address() as AddressInfo).port,
    async [Symbol.asyncDispose]() {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      for (const socket of sockets) socket.destroy();
      await closed;
    },
  };
}
