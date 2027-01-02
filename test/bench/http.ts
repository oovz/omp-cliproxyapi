import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo, Server, Socket } from "node:net";

/** How long to wait for a fixed port that another test run is using. */
const PORT_WAIT_MS = 60_000;

/**
 * Every OMP looks for model servers of other programs here whenever it starts: LM Studio, llama.cpp (two) and
 * Ollama. The system can hand out these ports like any other, and a bench would then count such a request, of
 * its own OMP or of another one on this machine, as one that the extension sent.
 */
const PROBED_BY_OMP = [1234, 8080, 9931, 11434];

/** Milliseconds, or a promise the scenario settles when the wait should end. */
export type Delay = number | Promise<unknown>;

/** Waits, but gives up as soon as the caller disconnects. Returns whether the caller is still there. */
export async function waitWhileOpen(delay: Delay, response: ServerResponse | Socket): Promise<boolean> {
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

/** Time for the client to read what was sent. Some discard it if the connection ends at the same moment. */
export const READ_MS = 50;

/** Sends what was written so far, then closes the connection without finishing the response. */
export function cutAfterFlush(response: ServerResponse): void {
  setTimeout(() => response.socket?.end(), READ_MS);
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

/**
 * Listens on a loopback port, unless `port` names it an ephemeral one that nobody else has a reason to ask.
 * Disposal also drops open and upgraded connections.
 */
export async function listen(server: Server, port = 0): Promise<Listener> {
  const sockets = new Set<Socket>();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  const deadline = Date.now() + PORT_WAIT_MS;
  while (true) {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
    try {
      await promise;
      if (port !== 0 || !PROBED_BY_OMP.includes((server.address() as AddressInfo).port)) break;
      const closed = Promise.withResolvers<void>();
      server.close(() => closed.resolve());
      await closed.promise;
    } catch (error) {
      const busy = port !== 0 && (error as NodeJS.ErrnoException).code === "EADDRINUSE";
      if (!busy || Date.now() > deadline) throw error;
      await Bun.sleep(200);
    } finally {
      server.off("error", reject);
      server.off("listening", resolve);
    }
  }
  return {
    port: (server.address() as AddressInfo).port,
    async [Symbol.asyncDispose]() {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      for (const socket of sockets) socket.destroy();
      await closed;
    },
  };
}
