import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  request as openRequest,
  type ServerResponse,
} from "node:http";
import { createServer as createTlsServer } from "node:https";
import { connect, type Socket } from "node:net";
import { Transform } from "node:stream";
import { EXTENSIONS_HEADER, MessageReader, rawHead } from "./frames.ts";
import { cutAfterFlush, type Delay, listen, READ_MS, readAll, sendBody, waitWhileOpen } from "./http.ts";
import type { MessageFacts, Recorder, RequestRecord } from "./record.ts";

export interface ProxyPort {
  name: string;
  /** Mount prefix, empty or like `/team/v1`. Requests outside it get a 404 and never reach CLIProxyAPI. */
  mount: string;
  /** A further prefix below `mount`, like `/deep`, that leads to the same place. For an address and its parent. */
  nested?: string;
  /** A fixed port, for addresses the user does not type. Only one bench at a time can have it. */
  port?: number;
  /** Serve HTTPS with this certificate, see `selfSigned`. */
  tls?: { cert: string; key: string };
}

/** Matches the catalog that decides which models are visible. */
export const ENHANCED_CATALOG = /^\/v1\/models\?(.*&)?client_version=/;
/** Matches the plain model list, which carries `owned_by`. */
export const OWNERSHIP_CATALOG = /^\/v1\/models$/;

/**
 * A change to matching requests. `delay` and `headers` combine with everything.
 * At most one of `respond`, `redirect`, `rewrite` and `cut` may be set.
 */
export interface Injection {
  /** Port name. Omit to match every port. */
  port?: string;
  method?: string;
  /** Path and query below the mount prefix. Strings match exactly. */
  path?: string | RegExp;
  /**
   * Match WebSocket handshakes, and only those. Without it an injection never matches one. `cut` then drops
   * the connection before or after the 101 of CLIProxyAPI reaches the client, or after a message that went
   * through the WebSocket. `rewrite` is not possible.
   */
  upgrade?: boolean;
  /** Number of requests to change. Defaults to all. */
  times?: number;
  /** Wait before anything else happens, including the request to CLIProxyAPI. */
  delay?: Delay;
  /** Extra response headers. */
  headers?: Record<string, string>;
  /** Answer without asking CLIProxyAPI. Strings are sent verbatim, other bodies as JSON. */
  respond?: { status?: number; body?: unknown };
  /** Redirect without asking CLIProxyAPI. `to` is an absolute URL. Status defaults to 307. */
  redirect?: { status?: 301 | 302 | 303 | 307 | 308; to: string };
  /** Edit the JSON CLIProxyAPI answered with. */
  // biome-ignore lint/suspicious/noExplicitAny: the shape depends on the endpoint
  rewrite?: (body: any) => unknown;
  /** Let CLIProxyAPI handle the request, then drop the connection to the client. */
  cut?: "before-headers" | "after-headers" | MessageCut;
}

/** Breaks an open WebSocket right after a message, which still arrives. */
export interface MessageCut {
  /** Type of the message, of either side. `response.create` is the request of the client. */
  after: string;
  /** In which exchange, counted by the requests on this connection. Defaults to the first. */
  exchange?: number;
  /** Break off only when this settles. Nothing that arrives in the meantime is passed on. */
  until?: Promise<unknown>;
}

export interface InjectionRecord {
  /** Milliseconds since the bench started. */
  at: number;
  /** `id` of the changed request. */
  request: number;
  port: string;
  action: "delay" | "headers" | "respond" | "redirect" | "rewrite" | "cut";
  detail: string;
}

export interface ProxyRecord extends RequestRecord {
  port: string;
  /** False when the path was outside the mount prefix of the port. */
  mounted: boolean;
  upgrade: boolean;
  /** What went through an open WebSocket. Null for everything else, also for a handshake that failed. */
  messages: SocketMessages | null;
  /** What the client got. */
  client: { status: number | null; outcome: "pending" | "complete" | "cut" | "closed" };
  /** What was sent on to CLIProxyAPI and the status it answered. Null when nothing was sent. */
  cpa: { path: string; status: number | null } | null;
}

export interface SocketMessages {
  /** Messages of the client, in order. `type` is `response.create` for a request to a model. */
  sent: ({ at: number; type: string | null } & MessageFacts)[];
  /** How many events of each type CLIProxyAPI sent, without those that a cut kept from the client. */
  received: Record<string, number>;
  /** Labels of the replies that arrived completely, to compare with `previousResponse` of a request. */
  completed: string[];
}

export interface ActiveInjection extends Disposable {
  /** Requests changed so far. */
  readonly fired: number;
}

export interface ObservingProxy extends AsyncDisposable {
  /** Service root address of a port, including its mount prefix. */
  url(port: string): string;
  requests: ProxyRecord[];
  injections: InjectionRecord[];
  /** The first active injection that matches a request applies. Disposing the result removes it. */
  inject(injection: Injection): ActiveInjection;
  /** Forget records and injections. */
  reset(): void;
}

class Rule implements ActiveInjection {
  fired = 0;

  constructor(
    readonly injection: Injection,
    readonly remove: () => void,
  ) {
    const { respond, redirect, rewrite, cut } = injection;
    if (injection.upgrade && rewrite) throw new Error("A handshake has no body to rewrite");
    if (!injection.upgrade && typeof cut === "object") throw new Error("Only a WebSocket has messages");
    const exclusive = [respond, redirect, rewrite, cut].filter((action) => action !== undefined).length;
    if (exclusive > 1) throw new Error("An injection takes one of respond, redirect, rewrite and cut");
    if (exclusive === 0 && injection.delay === undefined && !injection.headers) {
      throw new Error("The injection changes nothing");
    }
  }

  matches(port: string, method: string, path: string, upgrade: boolean): boolean {
    const { injection } = this;
    if (upgrade !== (injection.upgrade ?? false)) return false;
    if (this.fired >= (injection.times ?? Number.POSITIVE_INFINITY)) return false;
    if (injection.port !== undefined && injection.port !== port) return false;
    if (injection.method !== undefined && injection.method !== method) return false;
    if (injection.path === undefined) return true;
    return typeof injection.path === "string" ? injection.path === path : injection.path.test(path);
  }

  [Symbol.dispose](): void {
    this.remove();
  }
}

/** The type in a JSON event, not its SSE header. */
const eventType = (event: unknown): string | null => {
  const { type } = (event ?? {}) as { type?: unknown };
  return typeof type === "string" ? type : null;
};

/** OMP can stop reading at these events instead of waiting for HTTP EOF. Gemini drains to EOF. */
function terminalEvent(path: string) {
  switch (path.split("?", 1)[0]) {
    case "/v1/responses":
      return "response.completed";
    case "/v1/messages":
      return "message_stop";
    case "/v1/chat/completions":
      return "[DONE]";
  }
}

function isTerminal(frame: string, terminal: string): boolean {
  if (!frame.includes(terminal)) return false;
  const data = frame
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trimStart())
    .join("\n");
  if (terminal === "[DONE]") return data === terminal;
  try {
    return eventType(JSON.parse(data)) === terminal;
  } catch {
    // A malformed event is still passed through, but it cannot prove completion.
    return false;
  }
}

function forwardEvents(
  reply: IncomingMessage,
  response: ServerResponse,
  terminal: string,
  client: ProxyRecord["client"],
) {
  const decoder = new TextDecoder();
  let partial = "";
  const written = (error?: Error | null) => {
    if (!error && client.outcome === "pending") client.outcome = "complete";
  };
  reply.on("data", (chunk: Buffer) => {
    // An event can span writes or share one with earlier events. Count it only after the write
    // containing its final blank line succeeds, not just because CLIProxyAPI sent it to the proxy.
    const frames = (partial + decoder.decode(chunk, { stream: true })).split(/\r?\n\r?\n/);
    partial = frames.pop() ?? "";
    const last = frames.some((frame) => isTerminal(frame, terminal));
    if (!response.write(chunk, last ? written : undefined)) {
      reply.pause();
      response.once("drain", () => reply.resume());
    }
  });
  reply.once("end", () => response.end());
}

/** Path below the mount prefix, or null when the request is outside it. */
function belowMount({ mount, nested }: ProxyPort, path: string): string | null {
  const prefix = nested && path.startsWith(`${mount}${nested}/`) ? mount + nested : mount;
  return path.startsWith(`${prefix}/`) ? path.slice(prefix.length) : null;
}

export async function startProxy(
  target: string,
  ports: ProxyPort[],
  recorder: Recorder,
): Promise<ObservingProxy> {
  const cpa = new URL(target);
  const requests: ProxyRecord[] = [];
  const injections: InjectionRecord[] = [];
  let rules: Rule[] = [];

  function open(port: ProxyPort, request: IncomingMessage, upgrade: boolean): ProxyRecord {
    const record: ProxyRecord = {
      ...recorder.open(request),
      port: port.name,
      mounted: belowMount(port, request.url ?? "") !== null,
      upgrade,
      messages: null,
      client: { status: null, outcome: "pending" },
      cpa: null,
    };
    requests.push(record);
    return record;
  }

  /** The injection for a request, and how to write down what it does. */
  function take(record: ProxyRecord, path: string) {
    const { port, method, upgrade, id } = record;
    const rule = rules.find((candidate) => candidate.matches(port, method, path, upgrade));
    if (rule) rule.fired += 1;
    const log = (action: InjectionRecord["action"], detail: string) =>
      injections.push({ at: recorder.now(), request: id, port, action, detail });
    return { injection: rule?.injection ?? {}, log };
  }

  async function handle(port: ProxyPort, request: IncomingMessage, response: ServerResponse) {
    const record = open(port, request, false);
    const { client } = record;
    let needsTerminal = false;
    response.once("finish", () => {
      if (client.outcome === "pending") client.outcome = needsTerminal ? "cut" : "complete";
    });
    response.once("close", () => {
      if (client.outcome === "pending") client.outcome = "closed";
    });
    const answer = (status: number, headers: Record<string, string>, body?: unknown) => {
      client.status = status;
      sendBody(response, status, headers, body);
    };

    const raw = await readAll(request);
    recorder.readBody(record, raw);
    const path = belowMount(port, request.url ?? "");
    if (path === null) return answer(404, {}, "Outside the mount prefix");

    const { injection, log } = take(record, path);
    const { delay, headers: extra = {}, respond, redirect, rewrite, cut } = injection;
    if (delay !== undefined) {
      log("delay", typeof delay === "number" ? `${delay} ms` : "until released");
      if (!(await waitWhileOpen(delay, response))) return;
    }
    const logHeaders = () => {
      if (Object.keys(extra).length > 0) log("headers", Object.keys(extra).join(", "));
    };
    if (respond) {
      const { status = 200, body } = respond;
      logHeaders();
      log("respond", String(status));
      return answer(status, extra, body);
    }
    if (redirect) {
      const { status = 307, to } = redirect;
      logHeaders();
      log("redirect", `${status} to ${new URL(to).pathname}`);
      return answer(status, { ...extra, location: to });
    }

    const sent = { path: belowMount(port, record.path) ?? "", status: null as number | null };
    record.cpa = sent;
    const headers: IncomingHttpHeaders = { ...request.headers, host: cpa.host };
    const terminal = record.body?.stream ? terminalEvent(path) : undefined;
    // Editing JSON or observing the end of an event stream needs an uncompressed reply.
    if (rewrite || terminal) delete headers["accept-encoding"];
    const forwarded = openRequest({
      host: cpa.hostname,
      port: cpa.port,
      method: request.method,
      path,
      headers,
      agent: false,
    });
    response.once("close", () => forwarded.destroy());
    const answered = new Promise<IncomingMessage>((resolve, reject) => {
      forwarded.once("response", resolve);
      forwarded.on("error", reject);
    });
    forwarded.end(raw);
    let reply: IncomingMessage;
    try {
      reply = await answered;
    } catch (error) {
      if (response.destroyed) return;
      return answer(502, {}, `Bench: CLIProxyAPI did not answer: ${(error as Error).message}`);
    }
    const status = reply.statusCode ?? 0;
    sent.status = status;
    if (cut === "before-headers") {
      client.outcome = "cut";
      log("cut", cut);
      response.socket?.destroy();
      return;
    }
    if (rewrite) {
      const body = rewrite(JSON.parse((await readAll(reply)).toString("utf8")));
      logHeaders();
      log("rewrite", String(status));
      return answer(status, extra, body);
    }

    client.status = status;
    logHeaders();
    response.writeHead(status, { ...reply.headers, ...extra });
    response.flushHeaders();
    if (cut === "after-headers") {
      client.outcome = "cut";
      log("cut", cut);
      cutAfterFlush(response);
      return;
    }
    // CLIProxyAPI breaking off must look the same to the client, not like a finished response.
    const broken = () => {
      if (client.outcome === "pending") client.outcome = "cut";
      response.destroy();
    };
    reply.once("error", broken);
    reply.once("aborted", broken);
    if (terminal && status === 200 && reply.headers["content-type"]?.startsWith("text/event-stream")) {
      needsTerminal = true;
      forwardEvents(reply, response, terminal, client);
    } else {
      reply.pipe(response);
    }
  }

  /** The bytes of a WebSocket pass through unchanged, except that no compression is offered. */
  async function upgrade(port: ProxyPort, request: IncomingMessage, socket: Socket, head: Buffer) {
    const record = open(port, request, true);
    const { client } = record;
    socket.on("error", () => socket.destroy());
    socket.once("close", () => {
      if (client.outcome === "pending") client.outcome = "closed";
    });
    const refuse = (status: number, headers: Record<string, string>, body: unknown = "") => {
      client.status = status;
      client.outcome = "complete";
      const text = typeof body === "string" ? body : JSON.stringify(body);
      const length = Buffer.byteLength(text);
      socket.end(rawHead(status, { ...headers, "content-length": length, connection: "close" }) + text);
    };
    const path = belowMount(port, request.url ?? "");
    if (path === null) return refuse(404, {});

    const { injection, log } = take(record, path);
    const { delay, headers: extra = {}, respond, redirect, cut } = injection;
    if (delay !== undefined) {
      log("delay", typeof delay === "number" ? `${delay} ms` : "until released");
      if (!(await waitWhileOpen(delay, socket))) return;
    }
    const added = Object.keys(extra);
    if (added.length > 0) log("headers", added.join(", "));
    if (respond) {
      const { status = 200, body } = respond;
      log("respond", String(status));
      return refuse(status, extra, body);
    }
    if (redirect) {
      const { status = 307, to } = redirect;
      log("redirect", `${status} to ${new URL(to).pathname}`);
      return refuse(status, { ...extra, location: to });
    }
    const sent = { path: belowMount(port, record.path) ?? "", status: null as number | null };
    record.cpa = sent;
    const upstream = connect(Number(cpa.port), cpa.hostname, () => {
      const lines = [`${request.method} ${path} HTTP/1.1`];
      for (let index = 0; index < request.rawHeaders.length; index += 2) {
        const name = request.rawHeaders[index] ?? "";
        if (name.toLowerCase() === EXTENSIONS_HEADER) continue;
        lines.push(`${name}: ${name.toLowerCase() === "host" ? cpa.host : request.rawHeaders[index + 1]}`);
      }
      upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
    });
    let answer = Buffer.alloc(0);
    upstream.on("data", function readHead(chunk: Buffer) {
      answer = Buffer.concat([answer, chunk]);
      const end = answer.indexOf("\r\n\r\n");
      if (end < 0) return;
      upstream.off("data", readHead);
      const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(answer.toString("latin1"))?.[1]);
      sent.status = status;
      if (cut === "before-headers") {
        client.outcome = "cut";
        log("cut", cut);
        socket.destroy();
        return;
      }
      client.status = status;
      const lines = added.map((name) => `\r\n${name}: ${extra[name]}`).join("");
      const rest = answer.subarray(end + 4);
      socket.write(Buffer.concat([answer.subarray(0, end), Buffer.from(`${lines}\r\n\r\n`)]));
      if (cut === "after-headers") {
        client.outcome = "cut";
        log("cut", cut);
        setTimeout(() => socket.destroy(), READ_MS);
        return;
      }
      if (status === 101) {
        const { sent, received } = observe(
          record,
          typeof cut === "object" ? cut : undefined,
          async (what) => {
            client.outcome = "cut";
            log("cut", what);
            await Bun.sleep(READ_MS);
            socket.destroy();
          },
        );
        for (const stream of [sent, received]) stream.on("error", () => socket.destroy());
        sent.write(head);
        received.write(rest);
        socket.pipe(sent).pipe(upstream);
        upstream.pipe(received).pipe(socket);
        return;
      }
      upstream.write(head);
      socket.write(rest);
      socket.pipe(upstream);
      upstream.pipe(socket);
    });
    upstream.on("error", () => socket.destroy());
    upstream.once("close", () => socket.destroy());
    socket.once("close", () => upstream.destroy());
  }

  /**
   * Write down the messages of both directions, which pass through the returned streams. After the message
   * named by `cut` nothing else passes, and `breakOff` is called.
   */
  function observe(record: ProxyRecord, cut: MessageCut | undefined, breakOff: (what: string) => void) {
    const messages: SocketMessages = { sent: [], received: {}, completed: [] };
    record.messages = messages;
    let broken = false;
    /** Returns whether this message was the last one. */
    const isLast = (type: string | null): boolean => {
      const exchange = messages.sent.filter((message) => message.type === "response.create").length;
      if (broken || type !== cut?.after || exchange !== (cut.exchange ?? 1)) return false;
      broken = true;
      Promise.resolve(cut.until).then(() => breakOff(`after ${type}`));
      return true;
    };
    const follow = (onMessage: (text: string) => string | null): Transform => {
      /** Bytes of the current chunk that follow the last message. */
      let withheld = 0;
      const reader = new MessageReader((text, rest) => {
        if (isLast(onMessage(text))) withheld = rest;
      });
      return new Transform({
        transform(chunk: Buffer, _encoding, done) {
          const passing = !broken;
          try {
            reader.push(chunk);
          } catch (error) {
            // Records with a gap would let a scenario pass that saw nothing.
            messages.received[`bench-error:${(error as Error).message}`] = 1;
            return done(error as Error);
          }
          done(null, passing ? chunk.subarray(0, chunk.length - withheld) : undefined);
        },
      });
    };
    return {
      // Also written down after the cut, so that a repetition on the broken connection would show.
      sent: follow((text) => {
        const facts: MessageFacts = { path: record.path, body: null, probe: {} };
        const type = eventType(recorder.readBody(facts, Buffer.from(text)));
        messages.sent.push({ at: recorder.now(), type, ...facts });
        return type;
      }),
      received: follow((text) => {
        if (broken) return null;
        const event = JSON.parse(text);
        const type = eventType(event) ?? "unknown";
        messages.received[type] = (messages.received[type] ?? 0) + 1;
        if (type === "response.completed") {
          messages.completed.push(recorder.labels.of("response", String(event.response?.id)));
        }
        return type;
      }),
    };
  }

  await using started = new AsyncDisposableStack();
  const urls = new Map<string, string>();
  for (const port of ports) {
    const answer = (request: IncomingMessage, response: ServerResponse) => {
      handle(port, request, response).catch((error: Error) => {
        // The client disconnecting while it sends is part of a scenario. Anything else is a bench mistake.
        if (response.destroyed) return;
        if (response.headersSent) response.destroy();
        else sendBody(response, 500, {}, `Bench: ${error.message}`);
      });
    };
    const server = port.tls ? createTlsServer(port.tls, answer) : createServer(answer);
    server.on("upgrade", (request, socket, head) => {
      upgrade(port, request, socket as Socket, head).catch(() => socket.destroy());
    });
    const listener = started.use(await listen(server, port.port));
    urls.set(port.name, `${port.tls ? "https" : "http"}://127.0.0.1:${listener.port}${port.mount}`);
  }
  const listeners = started.move();

  return {
    url(port) {
      const url = urls.get(port);
      if (!url) throw new Error(`The proxy has no port named "${port}"`);
      return url;
    },
    requests,
    injections,
    inject(injection) {
      const rule: Rule = new Rule(injection, () => {
        rules = rules.filter((other) => other !== rule);
      });
      rules.push(rule);
      return rule;
    },
    reset() {
      requests.length = 0;
      injections.length = 0;
      rules = [];
    },
    [Symbol.asyncDispose]: () => listeners.disposeAsync(),
  };
}
