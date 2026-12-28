import type { Channel, ChannelKind } from "../bench/index.ts";

/** What the scenarios that every protocol has to pass need to know about one of them. */
export interface ProtocolCase {
  /** Last part of the scenario ID, as in `B4/responses`. */
  name: string;
  /** Whether models of this protocol need routing by owner. */
  routeByModelFamily: boolean;
  /** Serves `model` in such a way that the extension picks this protocol for it. */
  channel: Channel & { kind: ChannelKind };
  model: string;
  /** Where the requests arrive, below the service root. */
  path: string;
}

/** To add a protocol, add its entry. The scenarios `B4/...` and `B8/...` then exist for it as well. */
export const PROTOCOL_CASES: ProtocolCase[] = [
  {
    name: "responses",
    routeByModelFamily: false,
    channel: { kind: "codex", models: [{ name: "gpt-6.1-sol", alias: "acme/coder" }] },
    model: "acme/coder",
    path: "/v1/responses",
  },
];
