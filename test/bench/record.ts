import { createHmac, randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";

/**
 * Turns sensitive values into labels that only say whether two values were equal.
 * The digest is salted per bench, so a label cannot be traced back after the run.
 */
export class Labels {
  readonly #salt = randomBytes(32);
  readonly #labels = new Map<string, string>();
  readonly #counts = new Map<string, number>();

  #digest(value: string): string {
    return createHmac("sha256", this.#salt).update(value).digest("base64");
  }

  /** Give a value the bench itself invented a readable label. */
  name(value: string, label: string): void {
    this.#labels.set(this.#digest(value), label);
  }

  /** Same value, same label. New values are numbered in order of appearance: `call#1`, `call#2`. */
  of(kind: string, value: string): string {
    const digest = this.#digest(value);
    const known = this.#labels.get(digest);
    if (known) return known;
    const count = (this.#counts.get(kind) ?? 0) + 1;
    this.#counts.set(kind, count);
    const label = `${kind}#${count}`;
    this.#labels.set(digest, label);
    return label;
  }
}

export type Fact = string | number | boolean | null;

/**
 * Derives extra facts from a request body, for example a count or an enumerated value.
 * The body is only available during the call. Use `labels` to compare anything a user or model wrote.
 */
export type Probe = (request: { path: string; body: unknown }, labels: Labels) => Record<string, Fact>;

export interface Turn {
  /** Item type (`message`, `function_call`, ...). Chat messages with tool calls add one turn per call. */
  kind: string;
  role?: string;
  /** Links a tool call to its result. */
  call?: string;
  /** Set for system and developer turns only. */
  instructions?: string;
}

export interface BodyFacts {
  model: string | null;
  stream: boolean | null;
  effort: string | null;
  /** Field names of the body, nested objects as `parent.child`. Arrays are not entered. */
  fields: string[];
  tools: { type: string; name: string | null }[];
  turns: Turn[];
  /** Top-level Responses `instructions`. */
  instructions: string | null;
  cacheKey: string | null;
  /** The reply that a Responses request continues, `previous_response_id`. */
  previousResponse: string | null;
}

export interface RequestRecord {
  id: number;
  /** Milliseconds since the bench started. */
  at: number;
  method: string;
  /** Path and query as received. Credentials in the query are replaced by their label. */
  path: string;
  /** Header names only. */
  headers: string[];
  /** Label of the credential in each place one was sent. */
  keys: Record<string, string>;
  /** Null when the request has no JSON object body. */
  body: BodyFacts | null;
  probe: Record<string, Fact>;
}

/** What is kept of one message of a WebSocket. */
export type MessageFacts = Pick<RequestRecord, "path" | "body" | "probe">;

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const objects = (value: unknown): Json[] => (Array.isArray(value) ? value.filter(isObject) : []);
const text = (value: unknown): string | null => (typeof value === "string" ? value : null);

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  return objects(content)
    .map((part) => text(part.text) ?? "")
    .join("");
}

function messageTurn(message: Json, labels: Labels): Turn {
  const role = text(message.role) ?? "";
  const turn: Turn = { kind: "message", role };
  if (role === "system" || role === "developer") {
    turn.instructions = labels.of("instructions", contentText(message.content));
  }
  return turn;
}

function responsesTurns(body: Json, labels: Labels): Turn[] {
  if (typeof body.input === "string") return [{ kind: "message", role: "user" }];
  return objects(body.input).map((item) => {
    const kind = text(item.type) ?? "message";
    if (kind === "message") return messageTurn(item, labels);
    const call = text(item.call_id);
    return call === null ? { kind } : { kind, call: labels.of("call", call) };
  });
}

function chatTurns(body: Json, labels: Labels): Turn[] {
  return objects(body.messages).flatMap((message) => {
    const result = text(message.tool_call_id);
    if (result !== null) return [{ kind: "tool_result", role: "tool", call: labels.of("call", result) }];
    const calls = objects(message.tool_calls).map((call) => ({
      kind: "tool_call",
      call: labels.of("call", text(call.id) ?? ""),
    }));
    return [messageTurn(message, labels), ...calls];
  });
}

function claudeTurns(body: Json, labels: Labels): Turn[] {
  const blocks = (content: unknown) =>
    typeof content === "string" ? [{ type: "text", text: content }] : objects(content);
  const system = blocks(body.system).map((block) =>
    messageTurn({ role: "system", content: [block] }, labels),
  );
  const messages = objects(body.messages).flatMap((message) => {
    const turns = blocks(message.content).map(({ type, id, tool_use_id }): Turn => {
      if (type === "tool_use") return { kind: "tool_call", call: labels.of("call", text(id) ?? "") };
      if (type === "tool_result")
        return { kind: "tool_result", role: "tool", call: labels.of("call", text(tool_use_id) ?? "") };
      return messageTurn(message, labels);
    });
    // Several texts or images in a row are one turn.
    return turns.filter(({ kind }, index) => kind !== "message" || turns[index - 1]?.kind !== "message");
  });
  return [...system, ...messages];
}

const GEMINI_PATH = /\/models\/(.+):streamGenerateContent$/;

/** A result has the ID of its call only for models that OMP knows to accept one, so names link the two. */
function geminiTurns(body: Json, labels: Labels): Turn[] {
  const system = isObject(body.systemInstruction) ? objects(body.systemInstruction.parts) : [];
  const instructions = system.map((part) => ({
    ...{ kind: "message", role: "system" },
    instructions: labels.of("instructions", contentText([part])),
  }));
  const turns = objects(body.contents).flatMap((content) =>
    objects(content.parts).map((part): Turn => {
      for (const [field, kind] of [
        ["functionCall", "tool_call"],
        ["functionResponse", "tool_result"],
      ] as const) {
        const value = part[field];
        if (isObject(value)) {
          return { kind, call: labels.of("call", text(value.id) ?? text(value.name) ?? "") };
        }
      }
      return { kind: "message", role: text(content.role) ?? "" };
    }),
  );
  return [...instructions, ...turns];
}

function geminiEffort({ generationConfig }: Json): unknown {
  const config = isObject(generationConfig) ? generationConfig.thinkingConfig : undefined;
  const level = isObject(config) ? config.thinkingLevel : undefined;
  return typeof level === "string" ? level.toLowerCase() : undefined;
}

interface Reader {
  path: RegExp;
  turns(body: Json, labels: Labels): Turn[];
  effort(body: Json): unknown;
  /** Where the path and not the body names the model. */
  model?(path: string): string | undefined;
}

/** One entry per protocol. Requests that match none still get the protocol-independent facts. */
const READERS: Reader[] = [
  {
    path: /\/responses(\/compact)?$/,
    turns: responsesTurns,
    effort: (body) => isObject(body.reasoning) && body.reasoning.effort,
  },
  { path: /\/chat\/completions$/, turns: chatTurns, effort: (body) => body.reasoning_effort },
  {
    path: /\/messages$/,
    turns: claudeTurns,
    effort: (body) => isObject(body.output_config) && body.output_config.effort,
  },
  {
    path: GEMINI_PATH,
    turns: geminiTurns,
    effort: geminiEffort,
    model: (path) => GEMINI_PATH.exec(path)?.[1],
  },
];

/** Gemini groups the declarations of several functions into one tool. */
function declaredTools(body: Json): BodyFacts["tools"] {
  return objects(body.tools).flatMap((tool) => {
    if (Array.isArray(tool.functionDeclarations)) {
      return objects(tool.functionDeclarations).map(({ name }) => ({ type: "function", name: text(name) }));
    }
    return {
      // Gemini names its own search by a field instead of a type.
      type: text(tool.type) ?? ("googleSearch" in tool ? "googleSearch" : ""),
      name: text(tool.name) ?? (isObject(tool.function) ? text(tool.function.name) : null),
    };
  });
}

function readBody(pathAndQuery: string, body: Json, labels: Labels): BodyFacts {
  const path = pathAndQuery.replace(/\?.*$/, "");
  const reader = READERS.find((candidate) => candidate.path.test(path));
  const instructions = text(body.instructions);
  const cacheKey = text(body.prompt_cache_key);
  const previousResponse = text(body.previous_response_id);
  return {
    model: text(body.model) ?? reader?.model?.(path) ?? null,
    stream: typeof body.stream === "boolean" ? body.stream : null,
    effort: text(reader?.effort(body)),
    fields: Object.entries(body).flatMap(([name, value]) =>
      isObject(value) ? [name, ...Object.keys(value).map((child) => `${name}.${child}`)] : [name],
    ),
    tools: declaredTools(body),
    turns: reader?.turns(body, labels) ?? [],
    instructions: instructions === null ? null : labels.of("instructions", instructions),
    cacheKey: cacheKey === null ? null : labels.of("cache", cacheKey),
    previousResponse: previousResponse === null ? null : labels.of("response", previousResponse),
  };
}

const KEY_HEADERS = ["authorization", "x-api-key", "x-goog-api-key", "cf-aig-authorization"];
const KEY_PARAMETERS = ["key", "auth_token"];
/**
 * Long enough for enumerated values and labels. It only limits the size and notices a whole body or prompt that
 * was returned by mistake. A short text passes, so whatever a user or model could have written needs a label.
 */
const MAX_FACT_LENGTH = 64;

/** Creates the records of one bench, numbered in order of arrival across all receivers. */
export class Recorder {
  readonly #started = performance.now();
  #count = 0;

  constructor(
    readonly labels: Labels,
    readonly probe?: Probe,
  ) {}

  now(): number {
    return Math.round(performance.now() - this.#started);
  }

  open(request: IncomingMessage): RequestRecord {
    const keys: Record<string, string> = {};
    for (const header of KEY_HEADERS) {
      const value = request.headers[header];
      if (typeof value === "string") keys[header] = this.labels.of("key", value.replace(/^bearer\s+/i, ""));
    }
    const [pathname = "", query] = (request.url ?? "").split(/\?(.*)/s, 2);
    let path = pathname;
    if (query !== undefined) {
      const parameters = new URLSearchParams(query);
      for (const parameter of KEY_PARAMETERS) {
        const value = parameters.get(parameter);
        if (value === null) continue;
        keys[`query:${parameter}`] = this.labels.of("key", value);
        parameters.set(parameter, this.labels.of("key", value));
      }
      path = `${pathname}?${parameters}`;
    }
    this.#count += 1;
    return {
      id: this.#count,
      at: this.now(),
      method: request.method ?? "",
      path,
      headers: Object.keys(request.headers).sort(),
      keys,
      body: null,
      probe: {},
    };
  }

  /** Reads the facts of a body into the record and returns the parsed body for immediate use. */
  readBody(record: MessageFacts, raw: Buffer): unknown {
    let body: unknown;
    try {
      body = JSON.parse(raw.toString("utf8"));
    } catch {
      return undefined;
    }
    if (isObject(body)) record.body = readBody(record.path, body, this.labels);
    if (this.probe) {
      const facts = this.probe({ path: record.path, body }, this.labels);
      for (const [name, fact] of Object.entries(facts)) {
        if (typeof fact === "string" && fact.length > MAX_FACT_LENGTH) {
          throw new Error(`Probe "${name}" returned ${fact.length} characters. Return a label instead.`);
        }
      }
      record.probe = facts;
    }
    return body;
  }
}
