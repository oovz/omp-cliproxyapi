import {
  type Content,
  type Frame,
  nextId,
  outputTokens,
  type Protocol,
  REASONING_STATE,
  textDeltas,
} from "./upstream.ts";

/**
 * The Claude channel posts to `<base>/v1/messages?beta=true`. CLIProxyAPI hands these events to a Messages
 * client unchanged. OMP always streams, so there is no reply to a request that does not.
 */
function stream(content: Content): Frame[] {
  const { model, reasoning, text, tools } = content;
  const written = outputTokens(content);
  const frames: Frame[] = [];
  const send = (type: string, fields: Record<string, unknown>, stage?: Frame["stage"]) =>
    frames.push({ data: `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`, stage });

  send("message_start", {
    message: {
      ...{ id: nextId("msg"), type: "message", role: "assistant", model, content: [] },
      ...{ stop_reason: null, stop_sequence: null },
      usage: { input_tokens: content.inputTokens, output_tokens: Math.min(written, 1) },
    },
  });
  let index = 0;
  if (reasoning) {
    send("content_block_start", { index, content_block: { type: "thinking", thinking: "", signature: "" } });
    send("content_block_delta", { index, delta: { type: "thinking_delta", thinking: reasoning } });
    send("content_block_delta", { index, delta: { type: "signature_delta", signature: REASONING_STATE } });
    send("content_block_stop", { index });
    index += 1;
  }
  if (text !== "") {
    send("content_block_start", { index, content_block: { type: "text", text: "" } });
    for (const [part, delta] of textDeltas(text).entries()) {
      const stage = part === 0 ? "first-text" : undefined;
      send("content_block_delta", { index, delta: { type: "text_delta", text: delta } }, stage);
    }
    send("content_block_stop", { index }, "text");
    index += 1;
  }
  for (const [position, tool] of tools.entries()) {
    const { id, name } = tool;
    // There are no freeform tools. CLIProxyAPI declares them as functions with a single `input` argument.
    const input = JSON.stringify("input" in tool ? { input: tool.input } : tool.arguments);
    send("content_block_start", { index, content_block: { type: "tool_use", id, name, input: {} } });
    send("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: input } });
    send("content_block_stop", { index }, position === tools.length - 1 ? "tools" : undefined);
    index += 1;
  }
  const stop_reason = tools.length > 0 ? "tool_use" : "end_turn";
  send("message_delta", { delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: written } });
  send("message_stop", {});
  return frames;
}

export const claudeProtocol: Protocol = {
  base: "",
  route: /^\/v1\/messages(\?|$)/,
  streams: (body) => body?.stream === true,
  stream,
};
