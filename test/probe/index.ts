// A minimal stand-in for the extension, for checks of OMP itself. It registers the provider the way the
// extension does, with an address that cannot exist, and only its hooks know the real one. The connection
// is a file written by the test. Without that file every hook refuses to send.
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Tool } from "@oh-my-pi/pi-ai";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/register-builtins";
import { type ExtensionAPI, getAgentDir } from "@oh-my-pi/pi-coding-agent";

const PROVIDER_ID = "cliproxyapi";

/** `probe.json` in the agent directory. */
export interface ProbeConnection {
  root: string;
  key: string;
  /** Model IDs offered by discovery. */
  models: string[];
}

/** One line of `probe.jsonl` in the agent directory. Holds no key and no content. */
export interface ProbeCall {
  at: "discovery" | "stream" | "stream-aborted" | "search" | "search-aborted";
  mainThread: boolean;
  sessionId?: string;
  /** The hook received exactly the key of the connection. */
  fullKey: boolean;
  /** The hook had a connection and the right key, so it sent the request on. */
  sent: boolean;
  signal?: boolean;
  /** OMP passed the state that ties a request to a live session. */
  sessionState?: boolean;
  tools?: string[];
  /** Those of them that offer a native grammar. */
  grammarTools?: string[];
  /** Equal digests mean equal declarations, including descriptions, schemas and grammars. */
  toolsDigest?: string;
}

const file = (name: string) => join(getAgentDir(), name);

function connection(): ProbeConnection | undefined {
  try {
    return JSON.parse(readFileSync(file("probe.json"), "utf8"));
  } catch {
    return undefined;
  }
}

function record(call: Omit<ProbeCall, "mainThread">): void {
  appendFileSync(
    file("probe.jsonl"),
    `${JSON.stringify({ ...call, mainThread: Bun.isMainThread } satisfies ProbeCall)}\n`,
  );
}

function digest(tools: readonly Tool[]): string {
  const declared = tools.map(({ name, description, parameters, strict, customFormat, customWireName }) => ({
    name,
    description,
    parameters,
    strict,
    customFormat,
    customWireName,
  }));
  return createHash("sha256").update(JSON.stringify(declared)).digest("hex");
}

/** The connection, if `key` belongs to it. Records the call either way. */
function check(
  key: string | undefined,
  call: Omit<ProbeCall, "mainThread" | "fullKey" | "sent">,
): ProbeConnection {
  const connected = connection();
  const fullKey = connected !== undefined && key === connected.key;
  record({ ...call, fullKey, sent: fullKey });
  if (!connected || !fullKey) throw new Error("The probe is not connected.");
  return connected;
}

export default function (pi: ExtensionAPI): void {
  pi.registerProvider(PROVIDER_ID, {
    baseUrl: "https://cliproxyapi.invalid/v1",
    api: "openai-responses",
    rules: { "supports-websockets": true },
    oauth: {
      name: "Probe",
      login: async () => connection()?.key ?? "",
    },
    async fetchDynamicModels(key) {
      if (!key) return [];
      const { models } = check(key, { at: "discovery" });
      return models.map((id) => ({
        id,
        name: id,
        reasoning: false,
        input: ["text" as const],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128_000,
        maxTokens: 16_384,
      }));
    },
    stream(model, context, options) {
      const { sessionId, signal, providerSessionState, apiKey } = options;
      const tools = context.tools ?? [];
      const { root } = check(apiKey, {
        at: "stream",
        sessionId,
        signal: signal instanceof AbortSignal,
        sessionState: providerSessionState !== undefined,
        tools: tools.map((tool) => tool.name),
        grammarTools: tools.filter((tool) => tool.customFormat).map((tool) => tool.name),
        toolsDigest: digest(tools),
      });
      signal?.addEventListener("abort", () =>
        record({ at: "stream-aborted", sessionId, fullKey: true, sent: true }),
      );
      return streamOpenAIResponses(
        { ...model, api: "openai-responses", baseUrl: `${root}/v1` } as never,
        context,
        {
          ...options,
          maxHttpAttempts: 1,
          acceptEmptyResponse: true,
        } as never,
      );
    },
    async webSearch(params) {
      const { sessionId, signal } = params;
      const key = await params.modelRegistry.authStorage.keys.get(PROVIDER_ID, sessionId);
      const { root } = check(key, { at: "search", sessionId, signal: signal instanceof AbortSignal });
      signal?.addEventListener("abort", () =>
        record({ at: "search-aborted", sessionId, fullKey: true, sent: true }),
      );
      const { searchOpenAIResponses } = await import("@oh-my-pi/pi-coding-agent/web/search/providers/openai");
      return searchOpenAIResponses({ ...params, model: { ...params.model, baseUrl: `${root}/v1` } });
    },
    async generateImage() {
      throw new Error("The probe does not generate images.");
    },
  });
}
