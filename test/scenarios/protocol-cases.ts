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
  /** Where the requests arrive, below the service root. */
  path: string;
  /** Field of the output limit in the body of a request, nested ones as `parent.child`. */
  outputLimit: string;
  /** What a request says there if CLIProxyAPI announces no limit. Null if the field is left out. */
  unknownOutputLimit: number | null;
}

/**
 * To add a protocol, add its entry. The scenarios `B4/...`, `B8/...`, `P1/...` and, if it has owners, `R2/...`
 * then exist for it as well.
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
  },
  {
    name: "chat",
    owners: ["moonshot"],
    channel: { kind: "chat", name: "moonshot", models: [{ name: "kimi-k2", alias: "acme/writer" }] },
    model: "acme/writer",
    path: "/v1/chat/completions",
    outputLimit: "max_completion_tokens",
    unknownOutputLimit: null,
  },
];
