import {
  type Content,
  type Frame,
  nextId,
  outputTokens,
  type Protocol,
  SEARCH_QUERY,
  textDeltas,
} from "./upstream.ts";

/**
 * The Gemini channel posts to `<base>/v1beta/models/<name>:streamGenerateContent?alt=sse` when its client
 * streams. The name keeps its slashes. OMP always streams, so other methods are not answered.
 */
function stream({ model, text, tools, search }: Content): Frame[] {
  const written = outputTokens({ model, text, tools });
  const common = { responseId: nextId("gemini"), modelVersion: model };
  const send = (parts: object[], end = {}, usage = {}): string =>
    `data: ${JSON.stringify({
      candidates: [{ index: 0, content: { role: "model", parts }, ...end }],
      ...usage,
      ...common,
    })}\n\n`;

  const frames: Frame[] = [];
  const deltas = textDeltas(text);
  for (const [index, delta] of deltas.entries()) {
    frames.push({ data: send([{ text: delta }]), stage: index === 0 ? "first-text" : undefined });
  }
  // An SSE comment marks the end of the text, because Gemini has no event for it.
  if (deltas.length > 0) frames.push({ data: ": text done\n\n", stage: "text" });
  for (const [index, tool] of tools.entries()) {
    // Gemini has no freeform tools, so CLIProxyAPI declares them as functions with a single argument.
    const args = "input" in tool ? { input: tool.input } : tool.arguments;
    const part = { functionCall: { id: tool.id, name: tool.name, args } };
    frames.push({ data: send([part]), stage: index === tools.length - 1 ? "tools" : undefined });
  }
  const usageMetadata = {
    promptTokenCount: 11,
    candidatesTokenCount: written,
    totalTokenCount: 11 + written,
  };
  const groundingMetadata = search && {
    webSearchQueries: [SEARCH_QUERY],
    groundingChunks: [{ web: { uri: search.url, title: search.title } }],
    groundingSupports: [{ segment: { text }, groundingChunkIndices: [0] }],
  };
  const end = { finishReason: "STOP", groundingMetadata };
  frames.push({ data: send([{ text: "" }], end, { usageMetadata }) });
  return frames;
}

export const geminiProtocol: Protocol = {
  base: "",
  route: /^\/v1beta\/models\/.+:streamGenerateContent\?alt=sse$/,
  streams: () => true,
  stream,
};
