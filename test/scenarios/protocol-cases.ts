import type { Channel, ChannelKind } from "../bench/index.ts";

/** What the scenarios that every protocol has to pass need to know about one of them. */
export interface ProtocolCase {
  /** Last part of the scenario ID, as in `B4/responses`. */
  name: string;
  /** Owners whose models use this protocol while routing by owner is on. The default protocol has none. */
  owners: string[];
  /** Serves `model` in such a way that the extension picks this protocol for it. */
  channel: Channel & { kind: ChannelKind };
  model: string;
  /** Where the requests arrive, below the service root. `{model}` stands for the ID of the model, see `pathOf`. */
  path: string;
  /** Field of the output limit in the body of a request, nested ones as `parent.child`. */
  outputLimit: string;
  /** What a request says there if CLIProxyAPI announces no limit. Null if the field is left out. */
  unknownOutputLimit: number | null;
  reasoning: {
    /** The scenario that proves the levels of this protocol. */
    scenario: string;
    /** Field of the level in the body of a request, nested ones as `parent.child`. */
    field: string;
    /** What the field says for each level that OMP offers, weakest first. */
    levels: Record<string, string>;
    /** Every reasoning field of a request while reasoning is off, by its path. */
    off: Record<string, unknown>;
  };
}

/** Where a request to one model arrives. */
export const pathOf = ({ path }: ProtocolCase, model: string): string => path.replace("{model}", model);

/** The two OpenAI protocols take the same levels under the same names. */
const EFFORTS = Object.fromEntries(
  ["minimal", "low", "medium", "high", "xhigh", "max"].map((level) => [level, level]),
);

/**
 * To add a protocol, add its entry. The scenarios `B4/...`, `B8/...`, `P1/...`, `P6/...`, `P8/...`,
 * the one named in `reasoning` and, if it has owners, `R2/...` then exist for it as well. The mock upstream
 * and the reader of the level in `record.ts` have to know the protocol too.
 */
export const PROTOCOL_CASES: ProtocolCase[] = [
  {
    name: "responses",
    owners: [],
    channel: { kind: "codex", models: [{ name: "gpt-6.1-sol", alias: "acme/coder" }] },
    model: "acme/coder",
    path: "/v1/responses",
    outputLimit: "max_output_tokens",
    unknownOutputLimit: null,
    reasoning: {
      ...{ scenario: "P4", field: "reasoning.effort", levels: EFFORTS },
      off: { "reasoning.effort": "none" },
    },
  },
  {
    name: "chat",
    owners: ["moonshot"],
    channel: { kind: "chat", name: "moonshot", models: [{ name: "kimi-k2", alias: "acme/writer" }] },
    model: "acme/writer",
    path: "/v1/chat/completions",
    outputLimit: "max_completion_tokens",
    unknownOutputLimit: null,
    reasoning: {
      ...{ scenario: "P4", field: "reasoning_effort", levels: EFFORTS },
      off: { reasoning_effort: "none" },
    },
  },
  {
    name: "messages",
    owners: ["anthropic"],
    channel: { kind: "claude", models: [{ name: "claude-test", alias: "acme/thinker" }] },
    model: "acme/thinker",
    path: "/v1/messages?beta=true",
    outputLimit: "max_tokens",
    unknownOutputLimit: 16_384,
    reasoning: {
      ...{ scenario: "P5/messages", field: "output_config.effort" },
      levels: Object.fromEntries(["low", "medium", "high", "xhigh", "max"].map((level) => [level, level])),
      off: { "thinking.type": "disabled" },
    },
  },
  {
    name: "gemini",
    owners: ["google", "antigravity"],
    channel: { kind: "gemini", models: [{ name: "gemini-test", alias: "acme/gem" }] },
    model: "acme/gem",
    path: "/v1beta/models/{model}:streamGenerateContent?alt=sse",
    outputLimit: "generationConfig.maxOutputTokens",
    unknownOutputLimit: null,
    reasoning: {
      ...{ scenario: "P5/gemini", field: "generationConfig.thinkingConfig.thinkingLevel" },
      levels: { minimal: "MINIMAL", low: "LOW", medium: "MEDIUM", high: "HIGH", xhigh: "xhigh" },
      off: {
        "generationConfig.thinkingConfig.includeThoughts": false,
        "generationConfig.thinkingConfig.thinkingLevel": "MINIMAL",
      },
    },
  },
];
