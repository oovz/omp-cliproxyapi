import type { CatalogModel } from "./request.ts";

/**
 * What a request must know about a model but OMP does not carry, as fields of the enhanced catalog.
 * Only `true` counts, because older versions leave fields out. A new entry also reaches the snapshot.
 */
const FLAGS = {
  websockets: "prefer_websockets",
  // `apply_patch_tool_type` alone does not mean that the upstream accepts native grammar tools.
  grammarTools: "supports_openai_grammar_tools",
} as const;

export type Flags = Record<keyof typeof FLAGS, boolean>;

export const readFlags = (model: CatalogModel): Flags => mapFlags((_name, field) => model[field] === true);

export const areFlags = (value: Record<string, unknown>): value is Flags =>
  Object.keys(FLAGS).every((name) => typeof value[name] === "boolean");

function mapFlags(read: (name: string, field: string) => boolean): Flags {
  return Object.fromEntries(Object.entries(FLAGS).map(([name, field]) => [name, read(name, field)])) as Flags;
}
