import type {
  Api,
  AssistantMessageEventStream,
  Context,
  FetchImpl,
  Model,
  StreamOptions,
} from "@oh-my-pi/pi-ai/types";
import type { ProviderModelConfig } from "@oh-my-pi/pi-coding-agent";
import type { CatalogModel } from "../catalog/request.ts";
import type { SnapshotRow } from "../catalog/snapshot.ts";

export type Level = "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/**
 * Send "off" as the level "none", so that CLIProxyAPI decides what the upstream gets. By default OMP sends the
 * lowest level instead. Only for models with levels, because the others get no reasoning field at all.
 */
export const OFF_AS_NONE = { reasoningDisableMode: "none-effort" } as const;

/** Stands in for an unknown output limit. Requests leave it out wherever the protocol allows that. */
export const UNKNOWN_MAX_TOKENS = 16_384;

/** Everything the extension knows about one client protocol. Each protocol has its own file. */
export interface Protocol {
  api: "openai-responses" | "openai-completions" | "anthropic-messages" | "google-generative-ai";
  /**
   * With routing by owner, models of exactly these owners use this protocol, as CLIProxyAPI spells them.
   * Every other owner stays with the default protocol.
   */
  owners: readonly string[];
  thinking: {
    /** How OMP writes the level into the request. */
    mode: NonNullable<ProviderModelConfig["thinking"]>["mode"];
    /** Levels that OMP can send with this protocol, weakest first. */
    levels: readonly Level[];
    /** Send "off" as a value of its own. Without it OMP leaves the field out and the model may still think. */
    suppressWhenOff?: boolean;
  };
  /** Every request must name an output limit, even if CLIProxyAPI announces none. */
  requiresMaxTokens: boolean;
  /** Protocol details for OMP. `reasoning` tells whether the model has any usable level. */
  compat(model: CatalogModel, reasoning: boolean): ProviderModelConfig["compat"];
  /** How requests are sent. Requests of a protocol without it are refused. */
  sending?: Sending;
}

export interface Sending {
  /** Path below the service root that OMP's adapter expects at the end of its base address. */
  basePath: "/v1" | "/v1beta";
  /**
   * The model ID that `stream` will send. It can differ from `model.id`, because OMP merges some pairs of
   * models into one and picks the real one by reasoning level. Throws a Refusal if the user's settings would
   * send another one.
   */
  modelId(model: Model<Api>, options: StreamOptions): string;
  /** Hand the request to OMP's own adapter, with whatever this protocol needs in addition. */
  stream(request: Outgoing): AssistantMessageEventStream;
}

/** A request that passed every check. */
export interface Outgoing {
  /** A copy with the real address. The objects inside it still belong to OMP: replace them, never change them. */
  model: Model<Api>;
  context: Context;
  /** Also a copy. Its `fetch` checks every physical request. */
  options: StreamOptions & { fetch: FetchImpl };
  /** Result of `modelId`. */
  modelId: string;
  /** What the last refresh said about that model. */
  row: SnapshotRow;
}
