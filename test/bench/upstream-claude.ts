import {
  type Content,
  type Frame,
  nextId,
  outputTokens,
  type Protocol,
  REASONING_STATE,
  SEARCH_QUERY,
  textDeltas,
} from "./upstream.ts";

/**
 * The Claude channel posts to `<base>/v1/messages?beta=true`. CLIProxyAPI hands these events to a Messages
 * client unchanged.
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

/** OMP does not stream when it searches the web. */
function whole({ model, text, tools, inputTokens, search }: Content): unknown {
  if (tools.length > 0) throw new Error("Tool calls need a streaming request");
  const id = nextId("srvtoolu");
  const found = search && { type: "web_search_result", ...search, encrypted_content: "", page_age: null };
  const citations = search && [
    { type: "web_search_result_location", ...search, encrypted_index: "", cited_text: text },
  ];
  return {
    ...{ id: nextId("msg"), type: "message", role: "assistant", model },
    content: [
      ...(search
        ? [
            { type: "server_tool_use", id, name: "web_search", input: { query: SEARCH_QUERY } },
            { type: "web_search_tool_result", tool_use_id: id, content: [found] },
          ]
        : []),
      { type: "text", text, ...(citations ? { citations } : {}) },
    ],
    ...{ stop_reason: "end_turn", stop_sequence: null },
    usage: { input_tokens: inputTokens, output_tokens: outputTokens({ text, tools }) },
  };
}

export const claudeProtocol: Protocol = {
  base: "",
  route: /^\/v1\/messages(\?|$)/,
  streams: (body) => body?.stream === true,
  stream,
  whole,
};
