import { createServer, type Socket } from "node:net";
import { listen } from "./http.ts";

/** Something OMP asked its external HTTP proxy for. */
export interface ProxyAttempt {
  /** `CONNECT`, or the method of a plain HTTP request. */
  method: string;
  /** `host:port` for CONNECT, otherwise the absolute URL. */
  target: string;
  /** Names of the keys the proxy could read in the request head. */
  keys: string[];
}

export interface ForwardProxy extends AsyncDisposable {
  /** For `HTTPS_PROXY`, `HTTP_PROXY` or `PI_PROXY`. OMP never uses a proxy for loopback addresses. */
  url: string;
  attempts: ProxyAttempt[];
}

export interface ForwardProxyOptions {
  /** Keys to look for, by the name to report. */
  keys?: Record<string, string>;
  /** Take over the connection after a CONNECT. By default every request is refused, so nothing leaves this machine. */
  tunnel?: (target: string, client: Socket) => void;
}

/**
 * The external proxy a user may have configured, as opposed to the observing proxy in front of CLIProxyAPI.
 * It records what it is asked for and what it can read.
 */
export async function startForwardProxy({
  keys = {},
  tunnel = (_target, client) => {
    client.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
  },
}: ForwardProxyOptions = {}): Promise<ForwardProxy> {
  const attempts: ProxyAttempt[] = [];
  const server = createServer((client) => {
    let head = "";
    client.on("error", () => client.destroy());
    client.on("data", function read(chunk: Buffer) {
      head += chunk.toString("latin1");
      if (!head.includes("\r\n\r\n")) return;
      client.off("data", read);
      const [method = "", target = ""] = head.split(" ", 2);
      const seen = Object.keys(keys).filter((name) => head.includes(keys[name] ?? ""));
      attempts.push({ method, target, keys: seen });
      if (method === "CONNECT") return tunnel(target, client);
      client.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    });
  });
  const listener = await listen(server);
  return {
    url: `http://127.0.0.1:${listener.port}`,
    attempts,
    [Symbol.asyncDispose]: () => listener[Symbol.asyncDispose](),
  };
}
