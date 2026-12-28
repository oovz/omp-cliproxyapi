/** An unsuccessful HTTP answer. */
export interface Answer {
  status: number;
  body: string;
}

/**
 * What an unsuccessful answer means, most specific first: the first match applies.
 * To tell another case apart, add it here. The wording belongs to whoever reports it.
 */
const OUTCOMES = [
  { id: "key-rejected", matches: isKeyRejected },
  { id: "denied", matches: ({ status }: Answer) => status === 401 || status === 403 },
  { id: "redirected", matches: ({ status }: Answer) => status >= 300 && status < 400 },
  { id: "not-found", matches: ({ status }: Answer) => status === 404 },
  { id: "failed", matches: () => true },
] as const;

export type Outcome = (typeof OUTCOMES)[number]["id"];

export function classify(answer: Answer): Outcome {
  return OUTCOMES.find(({ matches }) => matches(answer))?.id ?? "failed";
}

/**
 * CLIProxyAPI also passes on 401 from its upstreams, and those say nothing about the user's key.
 * Only its own two answers do, and they have a string where upstream errors have an object.
 */
function isKeyRejected({ status, body }: Answer): boolean {
  if (status !== 401) return false;
  try {
    const content = JSON.parse(body);
    return ["Invalid API key", "Missing API key"].some((error) => Bun.deepEquals(content, { error }));
  } catch {
    return false;
  }
}
