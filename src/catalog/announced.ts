/** What CLIProxyAPI says about a model, without the values that OMP or the extension put in its place. */
export interface Announced {
  contextWindow?: number;
  maxTokens?: number;
  input?: string[];
}

/** The kinds of input that OMP knows, in its order. */
const INPUT_KINDS = ["text", "image", "audio"];

/**
 * Keep only the values that make sense. Used for the catalog and again for the snapshot, where a damaged value
 * must do no harm: the status compares with these, and nothing else reads them.
 */
export function validAnnounced(values: { [name in keyof Announced]: unknown }): Announced {
  const contextWindow = positiveInteger(values.contextWindow);
  const maxTokens = positiveInteger(values.maxTokens);
  const kinds: unknown[] = Array.isArray(values.input) ? values.input : [];
  const input = INPUT_KINDS.filter((kind) => kinds.includes(kind));
  return {
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(maxTokens === undefined ? {} : { maxTokens }),
    ...(input.length === 0 ? {} : { input }),
  };
}

export const positiveInteger = (value: unknown) =>
  Number.isSafeInteger(value) && (value as number) > 0 ? (value as number) : undefined;
