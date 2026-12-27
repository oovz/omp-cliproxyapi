/** A direct client for checking the bench itself. Scenarios use OMP instead. */
export interface StreamResult {
  status: number;
  headers: Headers;
  /** Parsed `data:` payloads, without the Chat end marker. */
  // biome-ignore lint/suspicious/noExplicitAny: events differ per protocol
  events: any[];
  /** Whether the connection broke before the response was finished. */
  broken: boolean;
}

export async function readStream(response: Response): Promise<StreamResult> {
  const decoder = new TextDecoder();
  let received = "";
  let broken = false;
  try {
    for await (const chunk of response.body ?? []) received += decoder.decode(chunk, { stream: true });
  } catch {
    broken = true;
  }
  const events = received
    .split("\n")
    .filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
    .map((line) => JSON.parse(line.slice("data: ".length)));
  return { status: response.status, headers: response.headers, events, broken };
}

export function send(root: string, path: string, key: string, body?: unknown, init: RequestInit = {}) {
  return fetch(`${root}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    ...init,
  });
}

/** Text assembled from the deltas of a Responses stream. */
export const deltaText = (events: StreamResult["events"]): string =>
  events
    .filter((event) => event.type === "response.output_text.delta")
    .map((event) => event.delta)
    .join("");

// biome-ignore lint/suspicious/noExplicitAny: bodies differ per endpoint
export const json = async (response: Response | Promise<Response>): Promise<any> => (await response).json();
