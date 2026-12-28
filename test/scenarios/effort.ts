import type { Labels, MessageFacts } from "../bench/record.ts";

// Reads from a Responses request which reasoning level is in force, and how OMP says so.

/** An item in the history that changes the level from there on. */
export const UPDATE = "configuration_update";

/** For a probe. One fact for each item of the history: the level of an update, or a label of the whole item. */
export function history(body: unknown, labels: Labels) {
  const { input = [], tools = [] } = (body ?? {}) as {
    input?: { type?: string; reasoning?: { effort: string } }[];
    tools?: unknown[];
  };
  const items = input.map((item, index) => [
    `item${index}`,
    item.type === UPDATE
      ? `${UPDATE}:${item.reasoning?.effort}`
      : labels.of("item", JSON.stringify({ ...item, id: undefined, status: undefined })),
  ]);
  return {
    ...Object.fromEntries(items),
    tools: tools.length > 0 ? labels.of("tools", JSON.stringify(tools)) : null,
  };
}

export const items = ({ probe }: MessageFacts) =>
  Object.entries(probe).flatMap(([name, fact]) => (name.startsWith("item") ? [String(fact)] : []));
export const updates = (message: MessageFacts) => items(message).filter((item) => item.startsWith(UPDATE));
/** The level named for the whole request. */
export const baseline = ({ body }: MessageFacts) => body?.effort;
/** The level in force for the newest message. */
export const effective = (message: MessageFacts) =>
  updates(message).at(-1)?.split(":")[1] ?? baseline(message);
