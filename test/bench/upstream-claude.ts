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
 * The Claude channel posts to `<base>/v1/messages?beta=true`. CLIProxyAPI hands these events to a Messages
 * client unchanged.
 */
function stream(content: Content): Frame[] {
  const { model, text, tools } = content;
  const written = outputTokens(content);
  const frames: Frame[] = [];
  const send = (type: string, fields: Record<string, unknown>, stage?: Frame["stage"]) =>
    frames.push({ data: `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`, stage });

  send("message_start", {
    message: {
      ...{ id: nextId("msg"), type: "message", role: "assistant", model, content: [] },
      ...{ stop_reason: null, stop_sequence: null },
      usage: { input_tokens: 11, output_tokens: Math.min(written, 1) },
    },
  });
  if (text !== "") {
    send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
    for (const [part, delta] of textDeltas(text).entries()) {
      const stage = part === 0 ? "first-text" : undefined;
      send("content_block_delta", { index: 0, delta: { type: "text_delta", text: delta } }, stage);
    }
    send("content_block_stop", { index: 0 }, "text");
  }
  for (const [position, tool] of tools.entries()) {
    const index = position + (text === "" ? 0 : 1);
    const { id, name } = tool;
    // There are no freeform tools. CLIProxyAPI declares them as functions with a single `input` argument.
    const input = JSON.stringify("input" in tool ? { input: tool.input } : tool.arguments);
    send("content_block_start", { index, content_block: { type: "tool_use", id, name, input: {} } });
    send("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: input } });
    send("content_block_stop", { index }, position === tools.length - 1 ? "tools" : undefined);
  }
  const stop_reason = tools.length > 0 ? "tool_use" : "end_turn";
  send("message_delta", { delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: written } });
  send("message_stop", {});
  return frames;
}

/** OMP does not stream when it searches the web. */
function whole({ model, text, tools, search }: Content): unknown {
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
    usage: { input_tokens: 11, output_tokens: outputTokens({ model, text, tools }) },
  };
}

export const claudeProtocol: Protocol = {
  base: "",
  route: /^\/v1\/messages(\?|$)/,
  streams: (body) => body?.stream === true,
  stream,
  whole,
};
