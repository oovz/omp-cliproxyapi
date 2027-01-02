import type { ProviderModelConfig } from "@oh-my-pi/pi-coding-agent";
import { chat } from "../protocols/chat.ts";
import { gemini } from "../protocols/gemini.ts";
import { messages } from "../protocols/messages.ts";
import { type Protocol, UNKNOWN_MAX_TOKENS } from "../protocols/protocol.ts";
import { responses } from "../protocols/responses.ts";
import { type Announced, positiveInteger, validAnnounced } from "./announced.ts";
import { readFlags } from "./flags.ts";
import type { CatalogModel, Catalogs } from "./request.ts";
import type { SnapshotRows } from "./snapshot.ts";

export const PROTOCOLS: readonly Protocol[] = [responses, chat, messages, gemini];

/** A model as OMP takes it from discovery. OMP reads `supportsTools`, but its public type lacks the field. */
export type ModelRow = ProviderModelConfig & { supportsTools: boolean };

const DEFAULT_CONTEXT_WINDOW = 128_000;
// OMP writes both fields to the terminal as given.
const safeName = (name: unknown): name is string =>
  typeof name === "string" && name.length > 0 && !/[\p{Cc}\p{Bidi_Control}]/u.test(name);

/** Models to show, and what to remember about them for sending. */
export function describeCatalogs({ enhanced, ownership }: Catalogs): {
  models: ModelRow[];
  rows: SnapshotRows;
} {
  const protocolOf = protocolsByOwner(ownership);
  const models: ModelRow[] = [];
  const rows: SnapshotRows = Object.create(null);
  for (const model of enhanced) {
    const { slug, visibility } = model;
    if (visibility !== "list" || !safeName(slug)) continue;
    const protocol = protocolOf(slug);
    const announced = readAnnounced(model);
    models.push(modelRow(slug, model, protocol, announced));
    rows[slug] = {
      ...{ api: protocol.api, ...readFlags(model) },
      ...(Object.keys(announced).length > 0 ? { announced } : {}),
    };
  }
  return { models, rows };
}

/** Only a clear owner leads away from the default. Names of models are never used to guess one. */
function protocolsByOwner(ownership: CatalogModel[] = []): (id: string) => Protocol {
  const owners = new Map<unknown, unknown>();
  for (const { id, owned_by } of ownership) {
    // Several owners count as none.
    owners.set(id, !owners.has(id) || owners.get(id) === owned_by ? owned_by : undefined);
  }
  return (id) => {
    const owner = owners.get(id);
    return PROTOCOLS.find((protocol) => protocol.owners.some((name) => name === owner)) ?? responses;
  };
}

/** Translate one catalog row for OMP. Limits and levels are what CLIProxyAPI announces, not tested facts. */
export function modelRow(
  id: string,
  model: CatalogModel,
  protocol: Protocol,
  announced = readAnnounced(model),
): ModelRow {
  const { maxTokens, input: kinds = [], contextWindow = DEFAULT_CONTEXT_WINDOW } = announced;
  const maxContextWindow = positiveInteger(model.max_context_window) ?? 0;
  const input = (["text", "image"] as const).filter((kind) => kinds.includes(kind));
  const thinking = thinkingLevels(model, protocol);
  return {
    id,
    name: safeName(model.display_name) ? model.display_name : id,
    api: protocol.api,
    input: input.length > 0 ? input : ["text"],
    contextWindow,
    ...(maxContextWindow > contextWindow ? { maxContextWindow } : {}),
    maxTokens: maxTokens ?? UNKNOWN_MAX_TOKENS,
    // Always explicit, because OMP otherwise takes the value of a known model with the same name.
    omitMaxOutputTokens: maxTokens === undefined && !protocol.requiresMaxTokens,
    // Always explicit, because OMP otherwise sends requests of its own to find out.
    reasoning: thinking !== undefined,
    ...(thinking ? { thinking } : {}),
    compat: protocol.compat(model, thinking !== undefined),
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    // OMP removes all tools from aliases that share a name with certain search models.
    supportsTools: true,
  };
}

function thinkingLevels(model: CatalogModel, { thinking }: Protocol): ProviderModelConfig["thinking"] {
  const { levels, ...control } = thinking;
  const announced = Array.isArray(model.supported_reasoning_levels) ? model.supported_reasoning_levels : [];
  const offered = new Set(announced.map((level) => level?.effort));
  const efforts = levels.filter((level) => offered.has(level));
  if (efforts.length === 0) return undefined;
  const defaultLevel = efforts.find((level) => level === model.default_reasoning_level);
  // OMP types levels as an enum whose values are these strings.
  return {
    ...control,
    efforts,
    ...(defaultLevel ? { defaultLevel } : {}),
  } as ProviderModelConfig["thinking"];
}

const readAnnounced = (model: CatalogModel): Announced =>
  validAnnounced({
    contextWindow: model.context_window,
    maxTokens: model.max_tokens,
    input: model.input_modalities,
  });
