const NAMES: Record<string, string> = {
  "openai-responses": "OpenAI Responses",
  "openai-completions": "OpenAI Chat Completions",
  "anthropic-messages": "Anthropic Messages",
  "google-generative-ai": "Google Gemini",
};

/** Name of a protocol for the user. */
export const protocolName = (api: string): string => NAMES[api] ?? api;
