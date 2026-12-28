import { type Content, type Frame, nextId, outputTokens, type Protocol, textDeltas } from "./upstream.ts";

const usage = (content: Pick<Content, "text" | "tools" | "inputTokens">) => {
  const read = content.inputTokens;
  const written = outputTokens(content);
  return { prompt_tokens: read, completion_tokens: written, total_tokens: read + written };
};

/** Chat has no freeform tools, so CLIProxyAPI declares them as functions with a single `input` argument. */
const functionCall = (tool: Content["tools"][number]) => ({
  id: tool.id,
  type: "function",
  function: {
    name: tool.name,
    arguments: JSON.stringify("input" in tool ? { input: tool.input } : tool.arguments),
  },
});

const header = (model: string) => ({
  id: nextId("chatcmpl"),
  created: Math.floor(Date.now() / 1000),
  model,
});

function stream({ model, reasoning, text, tools, inputTokens }: Content): Frame[] {
  const frames: Frame[] = [];
  const common = { ...header(model), object: "chat.completion.chunk" };
  const send = (fields: Record<string, unknown>, stage?: Frame["stage"]) =>
    frames.push({ data: `data: ${JSON.stringify({ ...common, ...fields })}\n\n`, stage });
  const delta = (value: Record<string, unknown>, stage?: Frame["stage"]) =>
    send({ choices: [{ index: 0, delta: value, finish_reason: null }] }, stage);

  delta({ role: "assistant", content: "" });
  // Chat has no field for a signature.
  if (reasoning) delta({ reasoning_content: reasoning });
  const deltas = textDeltas(text);
  for (const [index, content] of deltas.entries()) {
    delta({ content }, index === 0 ? "first-text" : undefined);
  }
  // An SSE comment marks the end of the text, because Chat has no event for it.
  if (deltas.length > 0) frames.push({ data: ": text done\n\n", stage: "text" });
  for (const [index, tool] of tools.entries()) {
    delta(
      { tool_calls: [{ index, ...functionCall(tool) }] },
      index === tools.length - 1 ? "tools" : undefined,
    );
  }
  const reason = tools.length > 0 ? "tool_calls" : "stop";
  send({ choices: [{ index: 0, delta: {}, finish_reason: reason }] });
  // The Chat channel always asks for usage, which arrives in a chunk of its own.
  send({ choices: [], usage: usage({ text, tools, inputTokens }) });
  frames.push({ data: "data: [DONE]\n\n" });
  return frames;
}

function whole({ model, text, tools, inputTokens }: Content): unknown {
  const message = {
    role: "assistant",
    content: text,
    ...(tools.length > 0 ? { tool_calls: tools.map(functionCall) } : {}),
  };
  const reason = tools.length > 0 ? "tool_calls" : "stop";
  return {
    ...header(model),
    object: "chat.completion",
    choices: [{ index: 0, message, finish_reason: reason }],
    usage: usage({ text, tools, inputTokens }),
  };
}

export const chatProtocol: Protocol = {
  base: "/v1",
  route: /^\/chat\/completions$/,
  streams: (body) => body?.stream === true,
  stream,
  whole,
};
