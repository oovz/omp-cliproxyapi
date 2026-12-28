import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { cutAfterFlush, type Delay, listen, readAll, sendBody, waitWhileOpen } from "./http.ts";
import type { Recorder, RequestRecord } from "./record.ts";

/**
 * Points a streamed reply passes, in this order.
 * `headers`: response headers sent. `first-text`: first part of the text sent. `text`: all text sent.
 * `tools`: all tool calls sent in full. The end of the stream follows and is never sent after a cut.
 */
export type Stage = "headers" | "first-text" | "text" | "tools";

export type ToolCall = { name: string; id?: string } & (
  | { arguments: Record<string, unknown> }
  /** Freeform input of a native grammar tool. */
  | { input: string }
);

export interface Page {
  title: string;
  url: string;
}

/** What the model says it searched for. */
export const SEARCH_QUERY = "bench query";

export interface Reply {
  /** Any status other than 200 sends `body` instead of a model reply. */
  status?: number;
  headers?: Record<string, string>;
  /** Error body. Strings are sent verbatim, other values as JSON. Defaults to an OpenAI-style error. */
  body?: unknown;
  /** Visible reasoning in front of everything else, with `REASONING_STATE` wherever the protocol has a place for it. */
  reasoning?: string;
  /** Defaults to "OK" when there are no tool calls. An empty string gives an empty reply. */
  text?: string;
  tools?: ToolCall[];
  /** Size of the conversation that the upstream reports. Defaults to 11, whatever was sent. */
  inputTokens?: number;
  /** The model searched the web by itself and found this page, which all of its text cites. */
  search?: Page;
  /** Wait before answering at all. */
  delay?: Delay;
  /** Wait in the middle of a streamed reply. */
  stall?: { after: Stage; until: Delay };
  /** Send this as one more event of the stream after the given stage, then end the response normally. */
  event?: { after: Stage; body: unknown };
  /** Drop the connection: `connection` without any response, otherwise right after the given stage. */
  cut?: "connection" | Stage;
}

export interface IncomingCall {
  record: Readonly<RequestRecord>;
  /** Parsed body, for deciding what to answer. It is not kept. */
  // biome-ignore lint/suspicious/noExplicitAny: scenarios read whichever protocol fields they need
  body: any;
}

export type Responder = (call: IncomingCall) => Reply;

export interface UpstreamRecord extends RequestRecord {
  status: number | null;
  outcome: "pending" | "complete" | "cut" | "caller-closed";
  /** Faults that took effect, such as `status:503`, `delay`, `stall:text`, `event:text` or `cut:first-text`. */
  faults: string[];
}

export interface Frame {
  data: string;
  /** Stage reached once this frame is sent. */
  stage?: Exclude<Stage, "headers">;
}

/**
 * What a provider attaches to its reasoning and only it can read: a signature or encrypted content. It is valid
 * Base64, because clients drop anything else before it could reach the wrong protocol.
 */
export const REASONING_STATE = Buffer.from("reasoning state of the mock upstream").toString("base64");

/** The complete content of a successful reply, with all defaults filled in. */
export interface Content {
  model: string;
  reasoning?: string;
  text: string;
  tools: (ToolCall & { id: string })[];
  inputTokens: number;
  search?: Page;
}

/** What a mock needs to know about one upstream protocol. */
export interface Protocol {
  /** Base path given to CLIProxyAPI. */
  base: string;
  /** Matches the inference path below `base`. */
  route: RegExp;
  streams(body: IncomingCall["body"]): boolean;
  stream(content: Content): Frame[];
  /** Reply to a request that does not stream. Omit when CLIProxyAPI always streams. */
  whole?(content: Content): unknown;
}

export interface Upstream extends AsyncDisposable {
  /** Base URL to configure as the channel address. */
  url: string;
  requests: UpstreamRecord[];
  /** Answer the next requests, one reply each, before the responder is asked. */
  enqueue(...replies: Reply[]): void;
  /** Answer all other requests. */
  respond(responder: Responder): void;
  /** Forget records, queued replies and the responder. */
  reset(): void;
}

let ids = 0;
/** Identifiers only have to be unique and must not repeat between benches of one process. */
export const nextId = (prefix: string): string => {
  ids += 1;
  return `${prefix}_bench${process.pid}x${ids}`;
};

/** Splits so that a stream can break between the first and the last piece of text. */
export function textDeltas(text: string): string[] {
  const middle = Math.ceil(text.length / 2);
  return [text.slice(0, middle), text.slice(middle)].filter((part) => part !== "");
}

/** An empty reply must also count as empty: clients treat one that used tokens as a model that only thought. */
export const outputTokens = ({ text, tools }: Pick<Content, "text" | "tools">): number =>
  text === "" && tools.length === 0 ? 0 : 7;

const defaultResponder: Responder = () => ({});

export async function startUpstream(protocol: Protocol, recorder: Recorder): Promise<Upstream> {
  const requests: UpstreamRecord[] = [];
  let queue: Reply[] = [];
  let responder = defaultResponder;

  async function answer(record: UpstreamRecord, reply: Reply, response: ServerResponse, body: unknown) {
    const { cut, stall, event, status = 200 } = reply;
    if (reply.delay !== undefined) {
      record.faults.push("delay");
      if (!(await waitWhileOpen(reply.delay, response))) return;
    }
    if (cut === "connection") {
      record.faults.push("cut:connection");
      record.outcome = "cut";
      response.socket?.destroy();
      return;
    }
    record.status = status;
    if (status !== 200) {
      record.faults.push(`status:${status}`);
      const error = {
        error: { message: `Mock upstream status ${status}`, type: "mock_error", code: "mock" },
      };
      sendBody(response, status, reply.headers ?? {}, reply.body ?? error);
      return;
    }

    const model = (body as { model?: string } | undefined)?.model ?? "";
    const tools = (reply.tools ?? []).map((tool) => ({ ...tool, id: tool.id ?? nextId("call") }));
    const { reasoning, inputTokens = 11, text = tools.length > 0 ? "" : "OK", search } = reply;
    const content = { model, reasoning, text, tools, inputTokens, search };
    if (!protocol.streams(body)) {
      if (!protocol.whole) throw new Error("This upstream only answers streaming requests");
      if (cut || stall || event) throw new Error("cut, stall and event need a streaming request");
      sendBody(response, 200, reply.headers ?? {}, protocol.whole(content));
      return;
    }

    const frames = protocol.stream(content);
    for (const stage of [cut, stall?.after, event?.after]) {
      if (stage && stage !== "headers" && !frames.some((frame) => frame.stage === stage)) {
        throw new Error(`The reply never reaches stage "${stage}"`);
      }
    }
    /** Returns whether the stream goes on. */
    const reached = async (stage: Stage): Promise<boolean> => {
      if (stall?.after === stage) {
        record.faults.push(`stall:${stage}`);
        if (!(await waitWhileOpen(stall.until, response))) return false;
      }
      if (event?.after === stage) {
        record.faults.push(`event:${stage}`);
        response.end(`data: ${JSON.stringify(event.body)}\n\n`);
        return false;
      }
      if (cut !== stage) return true;
      record.faults.push(`cut:${stage}`);
      record.outcome = "cut";
      cutAfterFlush(response);
      return false;
    };
    response.writeHead(200, { "content-type": "text/event-stream", ...reply.headers });
    response.flushHeaders();
    if (!(await reached("headers"))) return;
    for (const frame of frames) {
      if (response.destroyed) return;
      response.write(frame.data);
      if (frame.stage && !(await reached(frame.stage))) return;
    }
    response.end();
  }

  async function handle(request: IncomingMessage, response: ServerResponse) {
    const record: UpstreamRecord = {
      ...recorder.open(request),
      status: null,
      outcome: "pending",
      faults: [],
    };
    requests.push(record);
    response.once("finish", () => {
      if (record.outcome === "pending") record.outcome = "complete";
    });
    response.once("close", () => {
      if (record.outcome === "pending") record.outcome = "caller-closed";
    });
    try {
      const body = recorder.readBody(record, await readAll(request));
      const path = record.path.startsWith(protocol.base) ? record.path.slice(protocol.base.length) : "";
      if (request.method !== "POST" || !protocol.route.test(path)) {
        record.status = 404;
        sendBody(response, 404, {}, { error: { message: "The mock upstream has no such route" } });
        return;
      }
      await answer(record, queue.shift() ?? responder({ record, body }), response, body);
    } catch (error) {
      // A scripting mistake must be visible in the scenario instead of looking like a tested fault.
      record.faults.push(`bench-error:${(error as Error).message}`);
      if (response.headersSent) response.destroy();
      else sendBody(response, 500, {}, { error: { message: `Bench: ${(error as Error).message}` } });
    }
  }

  const listener = await listen(createServer((request, response) => void handle(request, response)));
  return {
    url: `http://127.0.0.1:${listener.port}${protocol.base}`,
    requests,
    enqueue: (...replies) => void queue.push(...replies),
    respond(next) {
      responder = next;
    },
    reset() {
      requests.length = 0;
      queue = [];
      responder = defaultResponder;
    },
    [Symbol.asyncDispose]: () => listener[Symbol.asyncDispose](),
  };
}
